import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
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
import { AuditLog } from '../../common/audit.js';
import { todayString } from '../../common/utils/dates.js';
import { newId } from '../../common/utils/ids.js';
import { changeSection } from '../students/students.service.js';
import { TestMark } from './tests.models.js';

describe('tests module', () => {
  let app: ReturnType<typeof createApp>;
  let admin: Tokens;
  let ayesha: Tokens; // class teacher of 5-A only
  let bashir: Tokens; // no sections at all
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let kids: Record<string, string>;

  const as = (tokens: Tokens) => {
    const auth = (r: request.Test) => r.set('Authorization', bearer(tokens));
    return {
      get: (path: string) => auth(request(app).get(`/api/v1${path}`)),
      post: (path: string, body: object = {}) =>
        auth(request(app).post(`/api/v1${path}`)).send(body),
      put: (path: string, body: object) => auth(request(app).put(`/api/v1${path}`)).send(body),
      patch: (path: string, body: object) => auth(request(app).patch(`/api/v1${path}`)).send(body),
      del: (path: string, body: object = {}) =>
        auth(request(app).delete(`/api/v1${path}`)).send(body),
    };
  };

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    admin = await login(app, school.admin);
    ayesha = await login(
      app,
      await createUser({
        username: 'ayesha',
        fullName: 'Ayesha',
        deviceCode: 'S1',
        assignedSectionIds: [school.s5A],
      }),
    );
    bashir = await login(
      app,
      await createUser({ username: 'bashir', fullName: 'Bashir', deviceCode: 'S2' }),
    );
    const actor = asAuthUser(school.admin);
    kids = {};
    for (const [name, roll] of [
      ['Ahmed', 1],
      ['Sana', 2],
      ['Bilal', 3],
      ['Hina', 4],
      ['Omar', 5],
    ] as const) {
      kids[name] = (
        await admit(
          actor,
          { classId: school.class5Id, sectionId: school.s5B },
          { fullName: name, rollNo: roll },
        )
      )._id;
    }
  });

  /** Example A, made by Bashir (who has no sections) for 5-B. */
  const exampleA = async (who: Tokens = bashir) => {
    const res = await as(who).post('/tests', {
      type: 'WEEKLY',
      classId: school.class5Id,
      sectionId: school.s5B,
      subjectName: ' Urdu ',
      totalMarks: 20,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data._id as string;
    const marks = await as(who).put(`/tests/${id}/marks`, [
      { studentId: kids.Ahmed, status: 'PRESENT', obtained: 16 },
      { studentId: kids.Sana, status: 'PRESENT', obtained: 20 },
      { studentId: kids.Bilal, status: 'PRESENT', obtained: 7 },
      { studentId: kids.Hina, status: 'ABSENT' },
      { studentId: kids.Omar, status: 'PRESENT', obtained: 9.5 },
    ]);
    expect(marks.body.data.rejected).toEqual([]);
    return id;
  };

  it('1, 6. a teacher with no sections tests any class; example A gives the same numbers', async () => {
    const id = await exampleA();
    expect((await as(bashir).post(`/tests/${id}/submit`)).status).toBe(200);
    const { data } = (await as(admin).get(`/tests/${id}`)).body;
    expect(data.test).toMatchObject({
      subjectName: 'Urdu',
      subjectKey: 'urdu',
      teacherName: 'Bashir',
      status: 'SUBMITTED',
      testDate: `${todayString()}T00:00:00.000Z`,
    });
    expect(data.summary).toMatchObject({
      present: 4,
      absent: 1,
      average: 65.63,
      highest: { obtained: 20, names: ['Sana'] },
      lowest: { obtained: 7, names: ['Bilal'] },
    });
  });

  it('2, 12. marks and total rules', async () => {
    const res = await as(bashir).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      sectionId: school.s5B,
      subjectName: 'Maths',
      totalMarks: 20,
    });
    const id = res.body.data._id as string;
    const { data } = (
      await as(bashir).put(`/tests/${id}/marks`, [
        { studentId: kids.Ahmed, status: 'PRESENT', obtained: 21 },
        { studentId: kids.Sana, status: 'PRESENT', obtained: 15.3 },
        { studentId: kids.Bilal, status: 'PRESENT', obtained: 15.5 },
        { studentId: kids.Hina, status: 'PRESENT', obtained: 0 },
      ])
    ).body;
    expect(data.rejected).toEqual([
      { studentId: kids.Ahmed, code: 'MARKS_EXCEED_TOTAL', message: 'Maximum is 20' },
      expect.objectContaining({ studentId: kids.Sana, code: 'INVALID_MARKS' }),
    ]);
    expect(data.accepted.map((m: { obtained: number }) => m.obtained)).toEqual([15.5, 0]);
    // Empty is not zero: clearing a box removes the mark again.
    await as(bashir).put(`/tests/${id}/marks`, [{ studentId: kids.Hina, status: 'EMPTY' }]);
    expect((await as(bashir).get(`/tests/${id}`)).body.data.marks).toHaveLength(1);

    const version = (await as(bashir).get(`/tests/${id}`)).body.data.test.version as number;
    const lower = await as(bashir).patch(`/tests/${id}`, { version, totalMarks: 15 });
    expect(lower.body.error.code).toBe('TOTAL_BELOW_ENTERED_MARKS');
    const ok = await as(bashir).patch(`/tests/${id}`, {
      version,
      totalMarks: 16,
      topic: 'Chapter 3',
    });
    expect(ok.body.data).toMatchObject({ totalMarks: 16, topic: 'Chapter 3' });
    // Class cannot change once marks exist.
    const moved = await as(bashir).patch(`/tests/${id}`, {
      version: ok.body.data.version,
      sectionId: school.s5A,
    });
    expect(moved.body.error.code).toBe('CONFLICT');

    const future = await as(bashir).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      subjectName: 'Maths',
      totalMarks: 10,
      testDate: '2999-01-01',
    });
    expect(future.body.error.code).toBe('TEST_DATE_IN_FUTURE');
    const big = await as(bashir).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      subjectName: 'Maths',
      totalMarks: 501,
    });
    expect(big.status).toBe(400);
  });

  it('3. submit needs every student; "mark absent and submit" works', async () => {
    const res = await as(bashir).post('/tests', {
      type: 'MONTHLY',
      classId: school.class5Id,
      sectionId: null, // whole class
      subjectName: 'English',
      totalMarks: 50,
    });
    const id = res.body.data._id as string;
    await as(bashir).put(`/tests/${id}/marks`, [
      { studentId: kids.Ahmed, status: 'PRESENT', obtained: 40 },
    ]);
    const fail = await as(bashir).post(`/tests/${id}/submit`);
    expect(fail.body.error).toMatchObject({ code: 'TEST_INCOMPLETE', details: { missing: 4 } });
    const done = await as(bashir).post(`/tests/${id}/submit`, { markAbsent: true });
    expect(done.body.data.status).toBe('SUBMITTED');
    const { summary } = (await as(admin).get(`/tests/${id}`)).body.data;
    expect(summary).toMatchObject({ present: 1, absent: 4, average: 80 });
  });

  it('4. everyone absent: no average, no crash', async () => {
    const res = await as(bashir).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      sectionId: school.s5B,
      subjectName: 'Urdu',
      totalMarks: 10,
    });
    const id = res.body.data._id as string;
    await as(bashir).post(`/tests/${id}/submit`, { markAbsent: true });
    const { data } = (await as(admin).get(`/tests/${id}`)).body;
    expect(data.summary).toMatchObject({ present: 0, absent: 5, average: null, highest: null });
    expect((await as(admin).get('/tests/reports/overview')).body.data.average).toBeNull();
  });

  it('5. one subject however it is typed', async () => {
    for (const name of ['Urdu', 'urdu', ' Urdu ']) {
      await as(bashir).post('/tests', {
        type: 'DAILY',
        classId: school.class5Id,
        subjectName: name,
        totalMarks: 10,
      });
    }
    const subjects = (await as(ayesha).get('/tests/subjects')).body.data;
    expect(subjects).toEqual([{ subjectKey: 'urdu', subjectName: 'Urdu', tests: 3 }]);
    expect((await as(admin).get('/tests?subjectKey=URDU ')).body.data.total).toBe(3);
  });

  it('7, 8. the teacher roster has only test fields; other teacher data stays limited', async () => {
    const pull = (await as(bashir).get('/sync/pull?since=0&limit=500')).body.data;
    expect(pull.changes.test_roster).toHaveLength(5);
    for (const doc of pull.changes.test_roster as Record<string, unknown>[]) {
      expect(Object.keys(doc).sort()).toEqual(
        [
          '_id',
          'admissionDate',
          'current',
          'fullName',
          'guardian',
          'status',
          'syncSeq',
          'version',
        ].sort(),
      );
      expect(Object.keys(doc.guardian as object)).toEqual(['fatherName']);
      expect(Object.keys(doc.current as object).sort()).toEqual(['classId', 'rollNo', 'sectionId']);
    }
    // The ordinary student list of a teacher is unchanged: Bashir has no sections.
    expect(pull.changes.students).toEqual([]);
    expect((await as(bashir).get('/students')).body.data.total).toBe(0);
    // The Admin's phone does not need a roster.
    expect(
      (await as(admin).get('/sync/pull?since=0&limit=500')).body.data.changes.test_roster,
    ).toEqual([]);
  });

  it("9. a teacher cannot reach another teacher's test or any report", async () => {
    const id = await exampleA();
    expect((await as(ayesha).get(`/tests/${id}`)).body.error.code).toBe('TEST_NOT_FOUND');
    expect(
      (await as(ayesha).put(`/tests/${id}/marks`, [{ studentId: kids.Ahmed, status: 'ABSENT' }]))
        .body.error.code,
    ).toBe('TEST_NOT_FOUND');
    expect(
      (await as(ayesha).patch(`/tests/${id}`, { version: 1, topic: 'x' })).body.error.code,
    ).toBe('TEST_NOT_FOUND');
    expect((await as(ayesha).del(`/tests/${id}`)).body.error.code).toBe('TEST_NOT_FOUND');
    expect((await as(ayesha).get('/tests')).body.data.total).toBe(0);
    expect((await as(bashir).get('/tests')).body.data.items[0]).toMatchObject({
      entered: 5,
      studentCount: 5,
      average: 65.63,
    });
    for (const path of [
      'overview',
      'teachers',
      `class?classId=${school.class5Id}`,
      `student/${kids.Ahmed}`,
    ]) {
      expect((await as(bashir).get(`/tests/reports/${path}`)).status, path).toBe(403);
    }
    expect((await as(bashir).post(`/tests/${id}/reopen`, { reason: 'mine' })).status).toBe(403);
    // A teacher id in the body is ignored: the test belongs to the signed-in user.
    const res = await as(ayesha).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      subjectName: 'Art',
      totalMarks: 10,
      teacherId: 'someone',
    });
    expect(res.body.data.teacherName).toBe('Ayesha');
  });

  it('10. after submit only the Admin can change it, with a reason in the audit log', async () => {
    const id = await exampleA();
    await as(bashir).post(`/tests/${id}/submit`);
    const locked = await as(bashir).put(`/tests/${id}/marks`, [
      { studentId: kids.Hina, status: 'PRESENT', obtained: 5 },
    ]);
    expect(locked.body.error.code).toBe('TEST_SUBMITTED');
    expect((await as(bashir).del(`/tests/${id}`)).body.error.code).toBe('TEST_SUBMITTED');

    const fixed = await as(admin).post(`/tests/${id}/correct-mark`, {
      studentId: kids.Hina,
      status: 'PRESENT',
      obtained: 12,
      reason: 'Paper found later',
    });
    expect(fixed.body.data).toMatchObject({ status: 'PRESENT', obtained: 12 });
    expect(
      (
        await as(admin).post(`/tests/${id}/correct-mark`, {
          studentId: kids.Hina,
          status: 'PRESENT',
          obtained: 12,
        })
      ).status,
    ).toBe(400);
    const reopened = await as(admin).post(`/tests/${id}/reopen`, { reason: 'Teacher asked' });
    expect(reopened.body.data.status).toBe('IN_PROGRESS');
    const audit = await AuditLog.find({ entityId: id }).sort({ at: 1 }).lean();
    expect(audit.map((a) => [a.action, a.reason])).toEqual([
      ['TEST_MARK_CORRECT', 'Paper found later'],
      ['TEST_REOPEN', 'Teacher asked'],
    ]);
    expect(audit[0]).toMatchObject({ before: { value: 'absent' }, after: { value: 12 } });

    expect((await as(admin).del(`/tests/${id}`)).status).toBe(400); // reason needed
    expect((await as(admin).del(`/tests/${id}`, { reason: 'Wrong class' })).status).toBe(200);
    const gone = await as(bashir).put(`/tests/${id}/marks`, [
      { studentId: kids.Hina, status: 'ABSENT' },
    ]);
    expect(gone.body.error.message).toBe(
      'This test was deleted by the Admin. Your last changes were not saved.',
    );
  });

  it('11. offline create, marks and submit, pushed twice: one test, one mark each', async () => {
    const testId = newId();
    const ops = [
      {
        type: 'SAVE_TEST',
        payload: {
          _id: testId,
          type: 'WEEKLY',
          classId: school.class5Id,
          sectionId: school.s5B,
          subjectName: 'Urdu',
          totalMarks: 20,
        },
      },
      ...Object.values(kids).map((studentId, i) => ({
        type: 'SAVE_TEST_MARK',
        payload: { testId, _id: newId(), studentId, status: 'PRESENT', obtained: 10 + i },
      })),
      { type: 'SUBMIT_TEST', payload: { testId } },
    ].map((op) => ({ ...op, opId: newId() }));
    const first = (await as(bashir).post('/sync/push', { operations: ops })).body.data.results;
    expect(first.map((r: { status: string }) => r.status)).toEqual(Array(7).fill('APPLIED'));
    const again = (await as(bashir).post('/sync/push', { operations: ops })).body.data.results;
    expect(again[0].status).toBe('DUPLICATE');
    expect(again.at(-1).status).toBe('DUPLICATE');
    expect(await TestMark.countDocuments({ testId })).toBe(5);
    expect((await as(admin).get('/tests')).body.data.total).toBe(1);
    const pull = (await as(bashir).get('/sync/pull?since=0&limit=500')).body.data;
    expect(pull.changes.tests).toHaveLength(1);
    expect(pull.changes.test_marks).toHaveLength(5);
    // Ayesha's phone never gets Bashir's test.
    expect((await as(ayesha).get('/sync/pull?since=0&limit=500')).body.data.changes.tests).toEqual(
      [],
    );
  });

  it('13. a student moved after the test keeps the old section in that test', async () => {
    const id = await exampleA();
    await as(bashir).post(`/tests/${id}/submit`);
    await changeSection(asAuthUser(school.admin), kids.Ahmed!, {
      toSectionId: school.s5A,
      reason: 'Parents asked',
    });
    const { data } = (await as(admin).get(`/tests/${id}`)).body;
    expect(
      data.summary.rows.find((r: { studentId: string }) => r.studentId === kids.Ahmed).sectionName,
    ).toBe('B');
    const report = (await as(admin).get(`/tests/reports/student/${kids.Ahmed}`)).body.data;
    expect(report.average).toBe(80);
  });

  it('14. the Admin overview counts every teacher; tests in progress do not change averages', async () => {
    const id = await exampleA(bashir);
    await as(bashir).post(`/tests/${id}/submit`);
    const open = await as(ayesha).post('/tests', {
      type: 'DAILY',
      classId: school.class5Id,
      sectionId: school.s5B,
      subjectName: 'Maths',
      totalMarks: 10,
    });
    await as(ayesha).put(`/tests/${open.body.data._id}/marks`, [
      { studentId: kids.Ahmed, status: 'PRESENT', obtained: 1 },
    ]);
    const overview = (await as(admin).get('/tests/reports/overview')).body.data;
    expect(overview).toMatchObject({ taken: 1, inProgress: 1, average: 65.63 });
    expect(overview.tests).toHaveLength(2);
    const teachers = (await as(admin).get('/tests/reports/teachers')).body.data;
    expect(
      teachers.map(
        (t: { teacherName: string; weekly: number; daily: number; inProgress: number }) => [
          t.teacherName,
          t.weekly,
          t.daily,
          t.inProgress,
        ],
      ),
    ).toEqual(
      expect.arrayContaining([
        ['Bashir', 1, 0, 0],
        ['Ayesha', 0, 1, 1],
      ]),
    );
    const cls = (
      await as(admin).get(`/tests/reports/class?classId=${school.class5Id}&sectionId=${school.s5B}`)
    ).body.data;
    expect(cls.columns).toHaveLength(1);
    expect(cls.rows.map((r: { cells: unknown[] }) => r.cells[0])).toEqual([16, 20, 7, 'ABS', 9.5]);
  });
});
