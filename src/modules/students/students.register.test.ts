import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  admit,
  asAuthUser,
  bearer,
  login,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { Student } from './students.model.js';
import {
  importRegister,
  planRegister,
  registerClassName,
  registerDate,
  type RegisterRow,
} from './students.register.js';

const row = (over: Partial<RegisterRow> = {}): RegisterRow => ({
  row: 6,
  admissionNo: 'APS&C-0002',
  name: 'Faraz  khan ',
  father: 'Sample Father',
  dateOfBirth: '15/03/2001',
  classAdmitted: undefined,
  admissionDate: 45020, // Excel shows 4-Apr-2023; it was typed 4/4/2023.
  address: 'Sample Street',
  ...over,
});

describe('reading the register', () => {
  it('reads text day first and swaps back the dates Excel turned around', () => {
    expect(registerDate('15/03/2001')).toBe('2001-03-15');
    expect(registerDate('28/5/1999')).toBe('1999-05-28');
    expect(registerDate(44989)).toBe('2023-04-03'); // stored as 4 March 2023, typed 3/4/2023
    expect(registerDate('12/3/1998f')).toBe('1998-03-12');
    for (const bad of [undefined, '', '01/', '26/04', '4/42009', '22/8/20', '31/2/2010']) {
      expect(registerDate(bad)).toBeNull();
    }
  });

  it('knows the ways a class is written', () => {
    expect(['P.G', 'PG', 'Play Group'].map(registerClassName)).toEqual(Array(3).fill('Playgroup'));
    expect(['oNe', '1st', 'two', '9th', 'Prep'].map(registerClassName)).toEqual([
      'Class 1',
      'Class 1',
      'Class 2',
      'Class 9',
      'Prep',
    ]);
    expect([undefined, '', 'x'].map(registerClassName)).toEqual([null, null, null]);
  });
});

describe('register students in School Records', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let tokens: Tokens;
  const get = (url: string) =>
    request(app).get(`/api/v1${url}`).set('Authorization', bearer(tokens));

  const run = async (rows: RegisterRow[]) => {
    const classes = await SchoolClass.find().lean();
    const plan = planRegister(rows, new Map(classes.map((c) => [c.name, c._id])), school.admin._id);
    return importRegister(plan, { id: school.admin._id, deviceCode: 'A' });
  };

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    tokens = await login(app, school.admin);
  });

  it('adds them once, as left, without inventing what is missing', async () => {
    const rows = [
      row({ classAdmitted: '5th' }),
      row({ row: 7, admissionNo: 'APS&C-3232', name: 'Sana', dateOfBirth: '', admissionDate: '' }),
    ];
    expect(await run(rows)).toEqual({ added: 2, skipped: [] });
    expect((await run(rows)).added).toBe(0);
    expect(await Student.countDocuments()).toBe(2);
    expect(await Voucher.countDocuments()).toBe(0);

    const list = await get('/students?status=WITHDRAWN&q=faraz');
    expect(list.body.data.items).toHaveLength(1);
    const first = list.body.data.items[0];
    expect(first).toMatchObject({
      admissionNo: 2,
      fullName: 'Faraz khan',
      dateOfBirth: '2001-03-15T00:00:00.000Z',
      admissionClassId: school.class5Id,
      withdrawal: null,
    });
    expect(first.gender).toBeUndefined();

    const sana = await Student.findOne({ admissionNo: 3232 }).lean();
    const record = await get(`/students/${sana!._id}/record`);
    expect(record.status).toBe(200);
    expect(record.body.data.student.dateOfBirth).toBeUndefined();
    expect(record.body.data.classHistory).toEqual([]);

    // New admissions go on after the register.
    const student = await admit(asAuthUser(school.admin), {
      classId: school.class5Id,
      sectionId: school.s5A,
    });
    expect(student.admissionNo).toBe(3233);
    // An ordinary student still needs every detail.
    await expect(
      new Student({ ...student.toObject(), gender: undefined }).validate(),
    ).rejects.toThrow(/gender/);
  });

  it('can be completed later; a certificate waits until it is', async () => {
    await run([row({ classAdmitted: '5th' })]);
    const s = (await Student.findOne({ admissionNo: 2 }))!;
    const check = () =>
      request(app)
        .post('/api/v1/certificates/check')
        .set('Authorization', bearer(tokens))
        .send({ type: 'CC', studentId: s._id });
    const before = await check();
    expect(before.status).toBe(400);
    expect(before.body.error.message).toMatch(/gender/);

    const patch = await request(app)
      .patch(`/api/v1/students/${s._id}`)
      .set('Authorization', bearer(tokens))
      .send({ version: s.version, gender: 'MALE' });
    expect(patch.status).toBe(200);
    expect((await check()).status).toBe(200);
  });

  it('are found page by page, by the class they joined in and by admission date', async () => {
    const { admissionNo: now } = await admit(
      asAuthUser(school.admin),
      { classId: school.class5Id, sectionId: school.s5A },
      { admissionDate: '2026-04-10' },
    );
    await run([
      row({ classAdmitted: '5th' }), // 4 April 2023
      row({ admissionNo: 'APS&C-3', classAdmitted: '5th', admissionDate: '15/4/2023' }),
      row({ admissionNo: 'APS&C-4', classAdmitted: '6th', admissionDate: '20/4/2024' }),
      row({ admissionNo: 'APS&C-5', classAdmitted: '5th', admissionDate: undefined }),
    ]);
    const numbers = async (query: string) => {
      const { body } = await get(`/students?${query}`);
      const { total, items } = body.data as { total: number; items: { admissionNo: number }[] };
      return [total, items.map((s) => s.admissionNo)];
    };

    expect(await numbers('limit=2')).toEqual([5, [2, 3]]);
    expect(await numbers('limit=2&page=3')).toEqual([5, [now]]);
    // Both ends are included; no date means not found.
    expect(await numbers('admittedFrom=2023-04-04&admittedTo=2023-04-15')).toEqual([2, [2, 3]]);
    expect(await numbers('admittedFrom=2024-01-01')).toEqual([2, [4, now]]);
    expect(await numbers('admittedTo=2023-04-14')).toEqual([1, [2]]);
    // Old students count only in School Records, never in the ordinary class filter.
    expect(await numbers(`recordClassId=${school.class5Id}`)).toEqual([4, [2, 3, 5, now]]);
    expect(await numbers(`classId=${school.class5Id}`)).toEqual([1, [now]]);
    expect(await numbers(`classId=${school.class5Id}&recordClassId=${school.class5Id}`)).toEqual([
      4,
      [2, 3, 5, now],
    ]);
    // Apps installed before this send only the class: "Left" must work for them too.
    expect(await numbers(`classId=${school.class5Id}&status=WITHDRAWN`)).toEqual([3, [2, 3, 5]]);
    expect(await numbers(`classId=${school.class5Id}&status=ACTIVE`)).toEqual([1, [now]]);
    expect(
      await numbers(`recordClassId=${school.class5Id}&admittedFrom=2023-04-10&q=faraz`),
    ).toEqual([1, [3]]);
    expect((await get('/students?admittedFrom=4-4-2023')).status).toBe(400);
  });
});
