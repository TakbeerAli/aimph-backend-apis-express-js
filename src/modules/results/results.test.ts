import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { ExamResult, Mark } from './results.models.js';

describe('results', () => {
  let app: ReturnType<typeof createApp>;
  let admin: Tokens;
  let teacher: Tokens;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let subjects: Record<string, string>;
  let ali: string;
  let hamza: string;
  let sara: string;

  const as = (tokens: Tokens) => ({
    get: (path: string) => request(app).get(`/api/v1${path}`).set('Authorization', bearer(tokens)),
    post: (path: string, body: object = {}) =>
      request(app).post(`/api/v1${path}`).set('Authorization', bearer(tokens)).send(body),
    put: (path: string, body: object) =>
      request(app).put(`/api/v1${path}`).set('Authorization', bearer(tokens)).send(body),
  });

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    admin = await login(app, school.admin);
    // The teacher has 5-A only.
    const t = await createUser({ assignedSectionIds: [school.s5A] });
    teacher = await login(app, t);
    const actor = asAuthUser(school.admin);
    ali = (await admit(actor, { classId: school.class5Id, sectionId: school.s5A }))._id;
    hamza = (
      await admit(
        actor,
        { classId: school.class5Id, sectionId: school.s5A },
        { fullName: 'Hamza Khan' },
      )
    )._id;
    sara = (
      await admit(
        actor,
        { classId: school.class5Id, sectionId: school.s5B },
        { fullName: 'Sara Bibi' },
      )
    )._id;
    subjects = {};
    for (const name of ['English', 'Maths']) {
      const res = await as(admin).post('/subjects', { name });
      expect(res.status).toBe(201);
      subjects[name] = res.body.data._id as string;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const setUpClass5 = () =>
    as(admin).put(`/class-subjects/${school.sessionId}/${school.class5Id}`, [
      { subjectId: subjects.English, totalMarks: 100 },
      { subjectId: subjects.Maths, totalMarks: 100, passMarks: 40 },
    ]);

  const createExam = async (classIds = [school.class5Id]) => {
    const res = await as(admin).post('/exams', {
      sessionId: school.sessionId,
      name: 'Final Exam 2026-27',
      type: 'ANNUAL',
      classIds,
      startDate: '2026-11-20',
      endDate: '2026-11-30',
    });
    expect(res.status).toBe(201);
    return res.body.data._id as string;
  };

  const openExam = async () => {
    expect((await setUpClass5()).status).toBe(200);
    const id = await createExam();
    const opened = await as(admin).post(`/exams/${id}/open`);
    expect(opened.status).toBe(200);
    return id;
  };

  const mark = (
    studentId: string,
    subject: string,
    obtained: number | null,
    status = 'ENTERED',
  ) => ({
    studentId,
    subjectId: subjects[subject]!,
    status,
    obtained,
  });

  const enterAll = (id: string) =>
    as(admin).put(`/exams/${id}/marks`, [
      mark(ali, 'English', 78),
      mark(ali, 'Maths', 91),
      mark(hamza, 'English', 30),
      mark(hamza, 'Maths', 60),
      mark(sara, 'English', 88),
      mark(sara, 'Maths', 95),
    ]);

  it('defaults pass marks to 33 % rounded up and snapshots the subjects when opened', async () => {
    const res = await setUpClass5();
    expect(res.body.data.map((s: { passMarks: number }) => s.passMarks)).toEqual([33, 40]);
    const id = await createExam();
    const opened = await as(admin).post(`/exams/${id}/open`);
    expect(opened.body.data.status).toBe('MARKS_OPEN');
    expect(opened.body.data.subjectsSnapshot[0].subjects).toMatchObject([
      { name: 'English', totalMarks: 100, passMarks: 33, countInTotal: true },
      { name: 'Maths', totalMarks: 100, passMarks: 40 },
    ]);
    expect(opened.body.data.gradeScaleSnapshot).toHaveLength(7);
  });

  it('9. rejects marks above the total and marks that are not whole or .5', async () => {
    const id = await openExam();
    const res = await as(admin).put(`/exams/${id}/marks`, [
      mark(ali, 'English', 101),
      mark(ali, 'Maths', 78.3),
      mark(hamza, 'English', 78.5),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.data.rejected.map((r: { errorCode: string }) => r.errorCode)).toEqual([
      'MARKS_EXCEED_TOTAL',
      'INVALID_MARKS',
    ]);
    // One bad row never blocks the others.
    expect(res.body.data.accepted).toHaveLength(1);
    expect(res.body.data.accepted[0]).toMatchObject({ obtained: 78.5, status: 'ENTERED' });
  });

  it('10. pushing the same marks twice creates no duplicates', async () => {
    const id = await openExam();
    const op = (opId: string) => ({
      opId,
      type: 'SAVE_MARK',
      payload: {
        examId: id,
        _id: '0192f0a0-0000-7000-8000-000000000001',
        ...mark(ali, 'English', 78),
      },
    });
    const first = await as(teacher).post('/sync/push', {
      operations: [op('0192f0a0-0000-7000-8000-0000000000a1')],
    });
    expect(first.body.data.results[0].status).toBe('APPLIED');
    const again = await as(teacher).post('/sync/push', {
      operations: [op('0192f0a0-0000-7000-8000-0000000000a2')],
    });
    expect(again.body.data.results[0].status).toBe('DUPLICATE');
    expect(await Mark.countDocuments({ examId: id })).toBe(1);
  });

  it('11. a teacher works only on their own sections, and pulls only their marks', async () => {
    const id = await openExam();
    const res = await as(teacher).put(`/exams/${id}/marks`, [
      mark(ali, 'English', 70),
      mark(sara, 'English', 70),
    ]);
    expect(res.body.data.accepted).toHaveLength(1);
    expect(res.body.data.rejected[0]).toMatchObject({ errorCode: 'SECTION_NOT_ASSIGNED' });
    await as(admin).put(`/exams/${id}/marks`, [mark(sara, 'English', 80)]);

    const pull = await as(teacher).get('/sync/pull?since=0');
    expect(pull.body.data.changes.marks.map((m: { studentId: string }) => m.studentId)).toEqual([
      ali,
    ]);
    expect(pull.body.data.changes.exams).toHaveLength(1);
    expect(pull.body.data.changes.subjects).toHaveLength(2);
    // The teacher cannot open, lock or publish.
    expect((await as(teacher).post(`/exams/${id}/lock`)).status).toBe(403);
    expect((await as(teacher).get(`/exams/${id}/progress`)).body.data.sections).toHaveLength(1);
  });

  it('a changed mark is a VERSION_CONFLICT unless the phone saw the latest version', async () => {
    const id = await openExam();
    const first = await as(admin).put(`/exams/${id}/marks`, [mark(ali, 'English', 70)]);
    const saved = first.body.data.accepted[0] as { version: number };
    // A phone that never saw the mark sends another value.
    const blind = await as(teacher).put(`/exams/${id}/marks`, [mark(ali, 'English', 75)]);
    expect(blind.body.data.rejected[0]).toMatchObject({
      errorCode: 'VERSION_CONFLICT',
      current: { obtained: 70 },
    });
    const informed = await as(teacher).put(`/exams/${id}/marks`, [
      { ...mark(ali, 'English', 75), version: saved.version },
    ]);
    expect(informed.body.data.accepted[0]).toMatchObject({ obtained: 75 });
  });

  it('12. an exam with a class that has no subjects cannot be opened', async () => {
    await setUpClass5();
    const id = await createExam([school.class5Id, school.class6Id]);
    const res = await as(admin).post(`/exams/${id}/open`);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('NO_SUBJECTS_CONFIGURED');
  });

  it('13. changing class subjects after opening does not change the exam', async () => {
    const id = await openExam();
    await as(admin).put(`/class-subjects/${school.sessionId}/${school.class5Id}`, [
      { subjectId: subjects.English, totalMarks: 50 },
    ]);
    const exams = await as(admin).get(`/exams?sessionId=${school.sessionId}`);
    expect(exams.body.data[0].subjectsSnapshot[0].subjects).toHaveLength(2);
    expect(exams.body.data[0].subjectsSnapshot[0].subjects[0].totalMarks).toBe(100);
    // Marks are still checked against the exam's own totals.
    const res = await as(admin).put(`/exams/${id}/marks`, [mark(ali, 'English', 90)]);
    expect(res.body.data.accepted).toHaveLength(1);
  });

  it('14. a mark pushed after the exam is locked is refused and not saved', async () => {
    const id = await openExam();
    expect((await as(admin).post(`/exams/${id}/lock`)).status).toBe(200);
    const res = await as(teacher).post('/sync/push', {
      operations: [
        {
          opId: '0192f0a0-0000-7000-8000-0000000000b1',
          type: 'SAVE_MARK',
          payload: { examId: id, ...mark(ali, 'English', 78) },
        },
      ],
    });
    expect(res.body.data.results[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'EXAM_LOCKED',
    });
    expect(await Mark.countDocuments({ examId: id })).toBe(0);
    // Reopening needs a reason.
    expect((await as(admin).post(`/exams/${id}/reopen`, {})).status).toBe(400);
    const reopened = await as(admin).post(`/exams/${id}/reopen`, { reason: 'Late papers' });
    expect(reopened.body.data.status).toBe('MARKS_OPEN');
  });

  it('15. publishing with missing marks lists them and saves nothing', async () => {
    const id = await openExam();
    await as(admin).put(`/exams/${id}/marks`, [
      mark(ali, 'English', 78),
      mark(ali, 'Maths', 91),
      mark(sara, 'English', 88),
    ]);
    await as(admin).post(`/exams/${id}/lock`);
    const res = await as(admin).post(`/exams/${id}/publish`);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RESULT_INCOMPLETE');
    const missing = res.body.error.details.missing as {
      label: string;
      subjectId: string;
      missing: number;
    }[];
    expect(
      missing.map((m) => [
        m.label,
        m.subjectId === subjects.English ? 'English' : 'Maths',
        m.missing,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['5-A', 'English', 1],
        ['5-A', 'Maths', 1],
        ['5-B', 'Maths', 1],
      ]),
    );
    expect(missing).toHaveLength(3);
    expect(await ExamResult.countDocuments({ examId: id })).toBe(0);
  });

  it('16. publish writes every result in one transaction (all or nothing)', async () => {
    const id = await openExam();
    await enterAll(id);
    await as(admin).post(`/exams/${id}/lock`);
    const spy = vi.spyOn(ExamResult, 'insertMany').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const failed = await as(admin).post(`/exams/${id}/publish`);
    expect(failed.status).toBe(500);
    expect(await ExamResult.countDocuments({ examId: id })).toBe(0);
    expect((await as(admin).get('/exams')).body.data[0].status).toBe('LOCKED');
    spy.mockRestore();

    const ok = await as(admin).post(`/exams/${id}/publish`);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'PUBLISHED' });
    expect(ok.body.data.headerSnapshot.schoolName).toBeTruthy();
    const results = await ExamResult.find({ examId: id }).lean();
    expect(results).toHaveLength(3);
    const hamzaResult = results.find((r) => r.studentId === hamza)!;
    // Hamza: English 30 < 33 -> FAIL, no position.
    expect(hamzaResult).toMatchObject({ result: 'FAIL', grade: 'F', classPosition: null });
    const saraResult = results.find((r) => r.studentId === sara)!;
    expect(saraResult).toMatchObject({ classPosition: 1, sectionPosition: 1, percentage: 91.5 });
    expect(results.find((r) => r.studentId === ali)).toMatchObject({
      classPosition: 2,
      sectionPosition: 1,
      percentage: 84.5,
    });
    // After publishing, marks are read-only.
    const late = await as(admin).put(`/exams/${id}/marks`, [mark(ali, 'English', 80)]);
    expect(late.body.error.code).toBe('EXAM_LOCKED');
  });

  it('17. later grade scale changes do not touch a published result', async () => {
    const id = await openExam();
    await enterAll(id);
    await as(admin).post(`/exams/${id}/lock`);
    await as(admin).post(`/exams/${id}/publish`);
    const before = await as(admin).get(`/exams/${id}/results/${ali}`);
    expect(before.body.data.grade).toBe('A+');

    const changed = await as(admin).put('/result-settings', {
      gradeScale: [
        { grade: 'P', minPercent: 90, remark: 'Pass+' },
        { grade: 'X', minPercent: 0, remark: 'Fail' },
      ],
    });
    expect(changed.status).toBe(200);
    const after = await as(admin).get(`/exams/${id}/results/${ali}`);
    expect(after.body.data.grade).toBe('A+');

    // A new exam uses the new scale.
    const second = await createExam();
    const opened = await as(admin).post(`/exams/${second}/open`);
    expect(opened.body.data.gradeScaleSnapshot.map((b: { grade: string }) => b.grade)).toEqual([
      'P',
      'X',
    ]);
  });

  it('18. a correction recomputes the class, raises the revision and is audited', async () => {
    const id = await openExam();
    await enterAll(id);
    await as(admin).post(`/exams/${id}/lock`);
    await as(admin).post(`/exams/${id}/publish`);
    const before = await ExamResult.find({ examId: id }).lean();

    const res = await as(admin).post(`/exams/${id}/results/${hamza}/correct-mark`, {
      subjectId: subjects.English,
      status: 'ENTERED',
      obtained: 99,
      reason: 'Paper rechecked',
    });
    expect(res.status).toBe(200);
    // Hamza now passes with 159/200 = 79.5 % (Ali 84.5, Sara 91.5): third.
    expect(res.body.data).toMatchObject({
      result: 'PASS',
      percentage: 79.5,
      classPosition: 3,
      revision: 2,
    });
    const after = await ExamResult.find({ examId: id }).lean();
    for (const id2 of [ali, sara]) {
      const b = before.find((r) => r.studentId === id2)!;
      const a = after.find((r) => r.studentId === id2)!;
      expect(a.obtainedMarks).toBe(b.obtainedMarks);
      expect(a.revision).toBe(1);
      expect(a.classPosition).toBe(b.classPosition);
    }
    const audit = await AuditLog.findOne({ action: 'MARK_CORRECTION' }).lean();
    expect(audit).toMatchObject({
      reason: 'Paper rechecked',
      before: { obtained: 30 },
      after: { obtained: 99 },
    });
  });

  it('19. a student who moved section after the exam stays in the old section', async () => {
    const id = await openExam();
    await enterAll(id);
    const moved = await as(admin).post(`/students/${ali}/change-section`, {
      toSectionId: school.s5B,
      date: '2026-12-05',
      reason: 'Parents asked',
    });
    expect(moved.status).toBe(200);
    await as(admin).post(`/exams/${id}/lock`);
    await as(admin).post(`/exams/${id}/publish`);
    const result = await as(admin).get(`/exams/${id}/results/${ali}`);
    expect(result.body.data).toMatchObject({ sectionId: school.s5A, sectionName: 'A' });
  });

  it('serves the six reports, draft before publishing and frozen after', async () => {
    const id = await openExam();
    await enterAll(id);
    const draft = await as(teacher).get(
      `/exams/${id}/reports/class-wise?classId=${school.class5Id}`,
    );
    expect(draft.body.data.published).toBe(false);
    // The teacher sees only 5-A.
    expect(draft.body.data.report.rows).toHaveLength(2);
    await as(admin).post(`/exams/${id}/lock`);
    await as(admin).post(`/exams/${id}/publish`);
    for (const type of [
      'class-wise',
      'subject-wise',
      'gazette',
      'failed',
      'absent',
      'statistics',
    ]) {
      const res = await as(admin).get(
        `/exams/${id}/reports/${type}?classId=${school.class5Id}&subjectId=${subjects.Maths}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ published: true, report: { type } });
    }
    const stats = await as(admin).get(`/exams/${id}/reports/statistics?classId=${school.class5Id}`);
    expect(stats.body.data.report.summary).toMatchObject({ students: 3, passed: 2, failed: 1 });
  });
});
