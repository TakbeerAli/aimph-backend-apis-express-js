import { createVerify, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admit,
  asAuthUser,
  bearer,
  createUser,
  login,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { newId } from '../../common/utils/ids.js';
import { saveSheet } from '../attendance/attendance.service.js';
import { createEvent } from '../calendar/calendar.service.js';
import { createPaymentBody } from '../payments/payments.schemas.js';
import { createPayment } from '../payments/payments.service.js';
import type { StudentDoc } from '../students/students.model.js';
import { User } from '../users/users.model.js';
import { generateVouchers } from '../vouchers/vouchers.generate.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { PushDevice } from './devices.model.js';
import { resultPublished } from './events.js';
import { fcmTransport, readServiceAccount, setPushTransport, type PushPayload } from './fcm.js';
import { messages } from './messages.js';
import { pushSettled } from './notify.js';
import { runDueReminders } from './reminders.js';

// "Today" is Thursday 26 Nov 2026, 10:30 in Karachi. Only Date is faked.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-26T10:30:00+05:00'));
});
afterAll(() => {
  vi.useRealTimers();
});

const TODAY = '2026-11-26';
const PHONE = { mother: 'phone-of-the-mother-0001', father: 'phone-of-the-father-0001' };
const TEACHER_PHONE = 'phone-of-the-teacher-001';
const ADMIN_PHONE = 'phone-of-the-admin-00001';

describe('push notifications', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let ali: StudentDoc;
  let sara: StudentDoc;
  let teacherActor: ReturnType<typeof asAuthUser>;
  let adminTokens: Tokens;
  let teacherTokens: Tokens;
  let mother: Tokens;
  let parentPassword: string;
  let sent: (PushPayload & { token: string })[];

  const register = (tokens: Tokens, token: string, language = 'en') =>
    request(app)
      .put('/api/v1/notifications/device')
      .set('Authorization', bearer(tokens))
      .send({ token, language });
  const signIn = async (username: string, password: string) =>
    (await request(app).post('/api/v1/auth/login').send({ username, password })).body
      .data as Tokens;
  /** What was sent, once everything in the background is done. */
  const outbox = async () => {
    await pushSettled();
    return sent.splice(0).map((m) => [m.token, m.title, m.body]);
  };

  beforeEach(async () => {
    setPushTransport(null);
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    const teacher = await createUser({ assignedSectionIds: [school.s5A] });
    teacherActor = asAuthUser(teacher);
    adminTokens = await login(app, school.admin);
    teacherTokens = await login(app, teacher);
    const in5A = { classId: school.class5Id, sectionId: school.s5A };
    ali = await admit(school.actor, in5A);
    sara = await admit(school.actor, in5A, {
      fullName: 'Sara Khan',
      gender: 'FEMALE',
      guardian: { fatherName: 'Imran Khan', relation: 'FATHER', phone: '0333-9998877' },
    });
    const made = await request(app)
      .post(`/api/v1/students/${ali._id}/parent-account`)
      .set('Authorization', bearer(adminTokens))
      .send({});
    parentPassword = made.body.data.password as string;
    mother = await signIn('923451112233', parentPassword);
    await register(mother, PHONE.mother);
    await register(teacherTokens, TEACHER_PHONE);
    await register(adminTokens, ADMIN_PHONE);
    sent = [];
    setPushTransport((token, payload) => {
      sent.push({ token, ...payload });
      return Promise.resolve('SENT');
    });
  });
  afterEach(async () => {
    await pushSettled();
    setPushTransport(null);
  });

  const mark = (status: 'ABSENT' | 'PRESENT', id = newId(), date = TODAY, reason?: string) =>
    saveSheet(reason ? school.actor : teacherActor, {
      id,
      sectionId: school.s5A,
      date,
      entries: [{ studentId: ali._id, status }],
      ...(reason && { reason }),
    });

  it('tells the parent when their child is absent, once, and when it was a mistake', async () => {
    const id = newId();
    await mark('ABSENT', id);
    expect(await outbox()).toEqual([
      [PHONE.mother, 'Absent today', 'Ali Raza was marked absent today.'],
    ]);
    await mark('ABSENT', id); // the phone sends it again
    expect(await outbox()).toEqual([]);
    await mark('PRESENT', id);
    expect((await outbox()).map((m) => m[1])).toEqual(['Attendance corrected']);
    // An earlier day corrected by the Admin is not news.
    await mark('ABSENT', newId(), '2026-11-25', 'Register checked');
    expect(await outbox()).toEqual([]);
  });

  it('writes in the language of each phone', async () => {
    const father = await signIn('923451112233', parentPassword);
    await register(father, PHONE.father, 'ur');
    await mark('ABSENT');
    const all = await outbox();
    expect(all).toHaveLength(2);
    expect(all.find((m) => m[0] === PHONE.father)?.[1]).toBe('آج غیر حاضر');
    expect(messages.holiday('Eid', '2026-12-01', '2026-12-03')('ur').body).toContain('1 دسمبر');
  });

  it('new vouchers and payments reach only the parent of that child', async () => {
    await generateVouchers(school.actor, {
      feeMonth: '2026-12',
      scope: 'ALL',
      addExamFee: false,
    });
    expect(await outbox()).toEqual([
      [
        PHONE.mother,
        'New fee voucher',
        'Ali Raza: December 2026 fee is PKR 2,500, due 10 December.',
      ],
    ]);

    const dec = await Voucher.findOne({ studentId: ali._id, feeMonth: '2026-12' }).orFail();
    const body = (receiptSeq: number, amount: number) =>
      createPaymentBody.parse({
        _id: newId(),
        receiptNo: `R-A-${String(receiptSeq).padStart(5, '0')}`,
        receiptSeq,
        studentId: ali._id,
        amount,
        method: 'CASH',
        paidAt: '2026-11-26T10:00:00+05:00',
        allocations: [{ voucherId: dec._id, amount }],
        receiptSnapshot: {
          studentName: 'Ali Raza',
          fatherName: 'Ahmed Raza',
          admissionNo: 1001,
          className: '5-A',
          months: ['2026-12'],
          previousBalance: 0,
          currentFee: amount,
          fine: 0,
          amountPaid: amount,
          remainingBalance: 0,
        },
      });
    const first = body(1, 2500);
    await createPayment(school.actor, first);
    await createPayment(school.actor, first); // sent twice: one message
    expect(await outbox()).toEqual([
      [PHONE.mother, 'Payment received', 'Ali Raza: PKR 2,500 received. Receipt R-A-00001.'],
    ]);
    // Offline double payment: the Admin is told to look at it.
    await createPayment(school.actor, body(2, 1000), 'SYNC');
    expect((await outbox()).map((m) => [m[0], m[1]])).toEqual([
      [PHONE.mother, 'Payment received'],
      [ADMIN_PHONE, 'Payment needs review'],
    ]);
  });

  it('complaints go to the Admin and the class teacher; replies go back to the parent', async () => {
    const other = await createUser({ username: 'other', deviceCode: 'S2' });
    await register(await login(app, other), 'phone-of-another-teacher');
    const as = (tokens: Tokens, path: string, body: object) =>
      request(app).post(`/api/v1${path}`).set('Authorization', bearer(tokens)).send(body);
    const made = await as(mother, '/parent/complaints', {
      studentId: ali._id,
      category: 'STUDIES',
      subject: 'Private matter',
      message: 'Something private.',
    });
    const all = await outbox();
    expect(all.map((m) => m[0]).sort()).toEqual([ADMIN_PHONE, TEACHER_PHONE].sort());
    expect(JSON.stringify(all)).not.toMatch(/private/i);

    await as(teacherTokens, `/complaints/${made.body.data._id as string}/replies`, {
      message: 'We will look into it.',
    });
    expect((await outbox()).map((m) => [m[0], m[1]])).toEqual([
      [PHONE.mother, 'The school replied'],
    ]);
  });

  it('a holiday goes to parents and teachers; a result to the parents of the class', async () => {
    await createEvent(school.actor, {
      type: 'HOLIDAY',
      name: 'Winter break',
      startDate: '2026-12-22',
      endDate: '2026-12-31',
      confirm: false,
    });
    const all = await outbox();
    expect(all.map((m) => m[0]).sort()).toEqual([PHONE.mother, TEACHER_PHONE].sort());
    expect(all[0]?.[2]).toBe('Winter break: 22 December to 31 December.');

    resultPublished('First Term', [ali._id, sara._id]);
    expect(await outbox()).toEqual([
      [
        PHONE.mother,
        'Result announced',
        "Ali Raza's result for First Term is ready. Ask the school for the card.",
      ],
    ]);
  });

  it('daily reminders: once a day, at their hour, only where something is missing', async () => {
    // Nov vouchers (admission) are due today; make them due in 3 days for Ali.
    await Voucher.collection.updateMany(
      { studentId: ali._id },
      {
        $set: { dueDate: new Date('2026-11-29T00:00:00Z') },
      },
    );
    await runDueReminders(new Date('2026-11-26T09:59:00+05:00'));
    expect(await outbox()).toEqual([]);
    await runDueReminders(new Date('2026-11-26T10:05:00+05:00'));
    expect(await outbox()).toEqual([
      [TEACHER_PHONE, 'Attendance not marked', "Please mark today's attendance for 5-A."],
    ]);
    await runDueReminders(new Date('2026-11-26T11:05:00+05:00'));
    expect(await outbox()).toEqual([
      [PHONE.mother, 'Fee due soon', 'Ali Raza: please pay PKR 7,500 by 29 November.'],
    ]);
    await runDueReminders(new Date('2026-11-26T11:10:00+05:00'));
    expect(await outbox()).toEqual([]);
  });

  it('a phone that signed out, or lost the app, is not messaged again', async () => {
    const father = await signIn('923451112233', parentPassword);
    await register(father, PHONE.father);
    // The father's phone signs out: the mother's still gets messages.
    await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', bearer(father))
      .send({ refreshToken: father.refreshToken, pushToken: PHONE.father });
    const id = newId();
    await mark('ABSENT', id);
    expect((await outbox()).map((m) => m[0])).toEqual([PHONE.mother]);

    // Firebase says the app is gone from the phone.
    setPushTransport(() => Promise.resolve('GONE'));
    await mark('PRESENT', id);
    await pushSettled();
    expect(await PushDevice.exists({ _id: PHONE.mother })).toBeNull();

    // An account switched off by the Admin gets nothing.
    await register(mother, PHONE.mother);
    await User.updateOne({ username: '923451112233' }, { $set: { isActive: false } });
    setPushTransport((token, payload) => {
      sent.push({ token, ...payload });
      return Promise.resolve('SENT');
    });
    await mark('ABSENT', id);
    expect(await outbox()).toEqual([]);
  });

  it('staff: signing in on another phone moves the notifications there', async () => {
    const again = await login(app, { username: 'staff1', deviceCode: 'S1' });
    expect(await PushDevice.countDocuments({ _id: TEACHER_PHONE })).toBe(0);
    await register(again, 'phone-of-the-teacher-002');
    expect(await PushDevice.countDocuments({ userId: teacherActor.id })).toBe(1);
    expect((await request(app).put('/api/v1/notifications/device').send({})).status).toBe(401);
  });

  it('Firebase being down never fails the work itself', async () => {
    setPushTransport(() => Promise.reject(new Error('down')));
    expect((await mark('ABSENT')).status).toBe('CREATED');
    await pushSettled();
  });
});

describe('Firebase sender', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const key = { project_id: 'demo', client_email: 'push@demo.test', private_key: privateKey };

  it('reads the key as JSON or base64, and ignores a broken one', () => {
    const json = JSON.stringify(key);
    expect(readServiceAccount(json)?.project_id).toBe('demo');
    expect(readServiceAccount(Buffer.from(json).toString('base64'))?.private_key).toBe(privateKey);
    expect(
      readServiceAccount(JSON.stringify({ ...key, private_key: privateKey.replace(/\n/g, '\\n') }))
        ?.private_key,
    ).toBe(privateKey);
    expect(readServiceAccount('nonsense')).toBeNull();
    expect(readServiceAccount('')).toBeNull();
  });

  it('signs in with the key once, then sends to the token', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const answers = [
      Response.json({ access_token: 'google-token', expires_in: 3600 }),
      Response.json({ name: 'ok' }),
      Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 }),
    ];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(answers.shift());
    });
    try {
      const transport = fcmTransport(key);
      const payload: PushPayload = {
        title: 'T',
        body: 'B',
        channel: 'fees',
        data: { type: 'fees' },
      };
      expect(await transport('tok', payload)).toBe('SENT');
      expect(await transport('tok', payload)).toBe('GONE');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toHaveLength(3); // one sign-in, two messages
    const jwt = (calls[0]?.init.body as URLSearchParams).get('assertion') ?? '';
    const [head, claims, signature] = jwt.split('.');
    expect(
      createVerify('RSA-SHA256')
        .update(`${head}.${claims}`)
        .verify(publicKey, signature ?? '', 'base64url'),
    ).toBe(true);
    expect(calls[1]?.url).toBe('https://fcm.googleapis.com/v1/projects/demo/messages:send');
    expect(JSON.parse(calls[1]?.init.body as string)).toEqual({
      message: {
        token: 'tok',
        notification: { title: 'T', body: 'B' },
        data: { type: 'fees' },
        android: { priority: 'HIGH', notification: { channel_id: 'fees' } },
      },
    });
  });
});
