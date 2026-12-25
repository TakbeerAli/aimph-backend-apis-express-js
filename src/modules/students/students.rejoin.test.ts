import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admit,
  bearer,
  createUser,
  login,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { AuditLog } from '../../common/audit.js';
import { enrolledStudents } from '../attendance/attendance.service.js';
import { generateVouchers } from '../vouchers/vouchers.generate.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Student, type StudentDoc } from './students.model.js';
import { importRegister, planRegister } from './students.register.js';

const api = '/api/v1/students';

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-20T10:00:00+05:00'));
});
afterAll(() => {
  vi.useRealTimers();
});

describe('a student who left becomes active again', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let tokens: Tokens;
  let ali: StudentDoc;

  const post = (path: string, body: object, as = tokens) =>
    request(app).post(`${api}/${path}`).set('Authorization', bearer(as)).send(body);
  const fresh = (id: string) => Student.findById(id).orFail();
  const in6A = () => ({ classId: school.class6Id, sectionId: school.s6A });

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    tokens = await login(app, school.admin);
    ali = await admit(
      school.actor,
      { classId: school.class5Id, sectionId: school.s5A },
      { rollNo: 12 },
    ); // Nov voucher 7,500
  });
  const leave = async (date = '2026-11-10') => {
    const res = await post(`${ali._id}/withdraw`, {
      date,
      reason: 'FINANCIAL',
      duesAction: 'KEPT_AS_DUES',
    });
    expect(res.status).toBe(200);
    return fresh(ali._id);
  };

  it('with new details, in another class, keeping history and dues', async () => {
    const { version } = await leave();
    const res = await post(`${ali._id}/rejoin`, {
      version,
      ...in6A(),
      rollNo: 3,
      date: '2026-11-18',
      fullName: 'Ali Raza Khan',
      guardian: { phone: '0300-7654321' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ voucher: null, leavingCertificates: [] });

    const s = (await fresh(ali._id)).toObject();
    expect(s).toMatchObject({
      status: 'ACTIVE',
      withdrawal: null,
      fullName: 'Ali Raza Khan',
      admissionNo: ali.admissionNo,
      current: { ...in6A(), sessionId: school.sessionId, rollNo: 3 },
    });
    expect(s.guardian.phone).toContain('3007654321');
    expect(s.classHistory.map((h) => [h.entryType, h.outcome, h.classId])).toEqual([
      ['NEW_ADMISSION', 'WITHDRAWN', school.class5Id],
      ['REJOINED', 'IN_PROGRESS', school.class6Id],
    ]);
    // The old dues are still owed and nothing new was charged.
    const vouchers = await Voucher.find({ studentId: ali._id }).lean();
    expect(vouchers.map((v) => v.balance)).toEqual([7500]);
    // Attendance: in 5-A until they left, nowhere in between, in 6-A from the day they came back.
    const on = async (section: string, day: string) =>
      (await enrolledStudents(section, day)).map((x) => x._id);
    expect(await on(school.s5A, '2026-11-10')).toEqual([ali._id]);
    expect(await on(school.s6A, '2026-11-17')).toEqual([]);
    expect(await on(school.s6A, '2026-11-18')).toEqual([ali._id]);
    const audit = await AuditLog.findOne({ action: 'STUDENT_REJOIN' }).lean();
    expect(audit?.before).toMatchObject({
      status: 'WITHDRAWN',
      withdrawal: { reason: 'FINANCIAL' },
    });
    // They get monthly vouchers of the new class again.
    await generateVouchers(school.actor, { feeMonth: '2026-12', scope: 'ALL', addExamFee: false });
    const dec = await Voucher.findOne({ studentId: ali._id, feeMonth: '2026-12' }).orFail();
    expect([dec.classId, dec.totalAmount]).toEqual([school.class6Id, 3000]);
  });

  it('on the same day they left (left by mistake) counts that day once', async () => {
    const { version } = await leave('2026-11-20');
    const res = await post(`${ali._id}/rejoin`, {
      version,
      classId: school.class5Id,
      sectionId: school.s5B,
    });
    expect(res.status).toBe(200);
    expect(await enrolledStudents(school.s5A, '2026-11-20')).toEqual([]);
    expect(await enrolledStudents(school.s5B, '2026-11-20')).toHaveLength(1);
    expect(await enrolledStudents(school.s5A, '2026-11-19')).toHaveLength(1);
  });

  it('charges only when asked, and never twice for a month', async () => {
    const bilal = await admit(
      school.actor,
      { classId: school.class5Id, sectionId: school.s5A },
      { admissionFees: { tuitionFee: 0, admissionFee: 0 } },
    );
    await post(`${bilal._id}/withdraw`, { reason: 'FINANCIAL', duesAction: 'COLLECTED' });
    const fees = { tuitionFee: 3000, admissionFee: 0, otherFee: 500, otherFeeLabel: 'Books' };
    const { version } = await fresh(bilal._id);
    const res = await post(`${bilal._id}/rejoin`, { version, ...in6A(), fees });
    expect(res.body.data.voucher).toMatchObject({ feeMonth: '2026-11', totalAmount: 3500 });

    // Older months still owed are shown on the new voucher, not added to it.
    const omar = await admit(
      school.actor,
      { classId: school.class5Id, sectionId: school.s5A },
      { admissionFees: { tuitionFee: 0, admissionFee: 0 } },
    );
    await generateVouchers(school.actor, {
      feeMonth: '2026-10',
      scope: 'STUDENT',
      studentId: omar._id,
      addExamFee: false,
    });
    await post(`${omar._id}/withdraw`, { reason: 'FINANCIAL', duesAction: 'KEPT_AS_DUES' });
    const back = await post(`${omar._id}/rejoin`, {
      version: (await fresh(omar._id)).version,
      ...in6A(),
      fees,
    });
    expect(back.body.data.voucher).toMatchObject({
      totalAmount: 3500,
      previousDues: { amount: 2500, months: ['2026-10'] },
    });

    const again = await leave();
    const second = await post(`${ali._id}/rejoin`, { version: again.version, ...in6A(), fees });
    expect(second.status).toBe(200);
    expect(second.body.data.voucher).toBeNull();
  });

  it('refuses wrong dates, taken roll numbers, active students and others than the Admin', async () => {
    const active = await post(`${ali._id}/rejoin`, { version: ali.version, ...in6A() });
    expect(active.status).toBe(409);
    await admit(school.actor, in6A(), { rollNo: 3 });
    const { version } = await leave();
    const rejoin = (body: object, as = tokens) =>
      post(`${ali._id}/rejoin`, { version, ...in6A(), ...body }, as);

    for (const [date, message] of [
      ['2026-11-21', /future/],
      ['2026-11-09', /left on 2026-11-10/],
      ['2026-03-30', /before the admission/],
    ] as const) {
      const res = await rejoin({ date });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(message);
      expect(res.body.error.details.fields.date).toMatch(message);
    }
    expect((await rejoin({ rollNo: 3 })).status).toBe(409);
    expect((await rejoin({ sectionId: school.s5A })).status).toBe(400);
    expect((await rejoin({ version: version - 1 })).body.error.code).toBe('VERSION_CONFLICT');
    expect((await rejoin({}, await login(app, await createUser()))).status).toBe(403);
    expect((await fresh(ali._id)).status).toBe('WITHDRAWN');
    expect(await AuditLog.countDocuments({ action: 'STUDENT_REJOIN' })).toBe(0);
  });

  it('a graduate can come back too', async () => {
    const s = await fresh(ali._id);
    s.status = 'GRADUATED';
    s.classHistory[0]!.outcome = 'GRADUATED';
    s.classHistory[0]!.endDate = new Date('2027-03-31T00:00:00.000Z');
    await s.save();
    const res = await post(`${ali._id}/rejoin`, { version: s.version, ...in6A() });
    expect(res.status).toBe(200);
    expect(await enrolledStudents(school.s5A, '2026-11-20')).toEqual([]);
    expect(await enrolledStudents(school.s6A, '2026-11-20')).toHaveLength(1);
  });

  it('an old register student needs the missing details first, then is an ordinary student', async () => {
    const classes = await SchoolClass.find().lean();
    const plan = planRegister(
      [
        {
          row: 6,
          admissionNo: 'APS&C-0002',
          name: 'Sample Student',
          father: 'Sample Father',
          dateOfBirth: '15/03/2015',
          classAdmitted: '5th',
          admissionDate: '',
          address: 'Sample Street',
        },
      ],
      new Map(classes.map((c) => [c.name, c._id])),
      school.admin._id,
    );
    await importRegister(plan, { id: school.admin._id, deviceCode: 'A' });
    const old = await Student.findOne({ admissionNo: 2 }).orFail();

    const early = await post(`${old._id}/rejoin`, { version: old.version, ...in6A() });
    expect(early.status).toBe(400);
    expect(Object.keys(early.body.error.details.fields).sort()).toEqual([
      'admissionDate',
      'gender',
      'guardian.phone',
    ]);

    const res = await post(`${old._id}/rejoin`, {
      version: old.version,
      ...in6A(),
      date: '2026-04-06',
      gender: 'FEMALE',
      admissionDate: '2022-04-01',
      guardian: { phone: '0345-1112233' },
    });
    expect(res.status).toBe(200);
    const s = (await fresh(old._id)).toObject();
    expect(s.fromRegister).toBeUndefined();
    expect(s).toMatchObject({
      status: 'ACTIVE',
      current: in6A(),
      admissionClassId: school.class5Id,
    });
    const list = await request(app)
      .get(`${api}?status=ACTIVE&classId=${school.class6Id}`)
      .set('Authorization', bearer(tokens));
    expect(list.body.data.items.map((x: { _id: string }) => x._id)).toEqual([old._id]);
  });
});
