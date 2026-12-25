import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  admit,
  asAuthUser,
  bearer,
  collect,
  createUser,
  login,
  PASSWORD,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { AuditLog } from '../../common/audit.js';
import { todayString } from '../../common/utils/dates.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { SchoolClass } from '../classes/classes.model.js';
import { ExamResult } from '../results/results.models.js';
import { Student } from '../students/students.model.js';
import { User, type UserDoc } from '../users/users.model.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { DeletedRecord } from './deletions.model.js';

describe('Super Admin deletes, parents see tests and results', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let boss: UserDoc;
  let bossTokens: Tokens;
  let adminTokens: Tokens;
  let ali: string;
  let sara: string;

  const as = (tokens: Tokens) => {
    const auth = (r: request.Test) => r.set('Authorization', bearer(tokens));
    return {
      get: (path: string) => auth(request(app).get(`/api/v1${path}`)),
      post: (path: string, body: object = {}) =>
        auth(request(app).post(`/api/v1${path}`)).send(body),
      put: (path: string, body: object) => auth(request(app).put(`/api/v1${path}`)).send(body),
      patch: (path: string, body: object) => auth(request(app).patch(`/api/v1${path}`)).send(body),
      del: (path: string) => auth(request(app).delete(`/api/v1${path}`)),
    };
  };
  const pull = async (tokens: Tokens, since: number) =>
    (await as(tokens).get(`/sync/pull?since=${since}&limit=500`)).body.data as {
      changes: Record<string, Record<string, unknown>[]>;
      nextSince: number;
    };

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    boss = await createUser({ role: 'ADMIN', username: 'boss', deviceCode: 'SA' });
    await User.updateOne({ _id: boss._id }, { isSuperAdmin: true });
    bossTokens = await login(app, boss);
    adminTokens = await login(app, school.admin);
    const actor = asAuthUser(school.admin);
    const in5A = { classId: school.class5Id, sectionId: school.s5A };
    ali = (await admit(actor, in5A))._id;
    // Another family.
    sara = (
      await admit(actor, in5A, {
        fullName: 'Sara Bibi',
        guardian: { fatherName: 'Imran', relation: 'FATHER', phone: '0333-9998877' },
      })
    )._id;
  });

  const publishedExam = async () => {
    const subject = (await as(bossTokens).post('/subjects', { name: 'English' })).body.data._id;
    await as(bossTokens).put(`/class-subjects/${school.sessionId}/${school.class5Id}`, [
      { subjectId: subject, totalMarks: 100 },
    ]);
    const exam = await as(bossTokens).post('/exams', {
      sessionId: school.sessionId,
      name: 'Final Exam',
      type: 'ANNUAL',
      classIds: [school.class5Id],
      startDate: todayString(),
      endDate: todayString(),
    });
    const id = exam.body.data._id as string;
    await as(bossTokens).post(`/exams/${id}/open`);
    await as(bossTokens).put(`/exams/${id}/marks`, [
      { studentId: ali, subjectId: subject, status: 'ENTERED', obtained: 78 },
      { studentId: sara, subjectId: subject, status: 'ENTERED', obtained: 91 },
    ]);
    return { id, subject: subject as string };
  };
  const publish = async (id: string) => {
    await as(bossTokens).post(`/exams/${id}/lock`);
    const res = await as(bossTokens).post(`/exams/${id}/publish`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const classTest = async (submit = true) => {
    const res = await as(bossTokens).post('/tests', {
      type: 'WEEKLY',
      classId: school.class5Id,
      sectionId: school.s5A,
      subjectName: 'Urdu',
      topic: 'Chapter 1',
      totalMarks: 20,
    });
    const id = res.body.data._id as string;
    await as(bossTokens).put(`/tests/${id}/marks`, [
      { studentId: ali, status: 'PRESENT', obtained: 15 },
      { studentId: sara, status: 'PRESENT', obtained: 20 },
    ]);
    if (submit) expect((await as(bossTokens).post(`/tests/${id}/submit`)).status).toBe(200);
    return id;
  };
  const parentOf = async (studentId: string): Promise<Tokens> => {
    const made = await as(bossTokens).post(`/students/${studentId}/parent-account`);
    const { username, password } = made.body.data;
    const res = await request(app).post('/api/v1/auth/login').send({ username, password });
    expect(res.status).toBe(200);
    return res.body.data as Tokens;
  };

  it('is for the Super Admin only', async () => {
    const teacher = await createUser();
    for (const path of [
      `/users/${teacher._id}`,
      `/classes/${school.class6Id}`,
      `/sessions/${school.sessionId}`,
      `/students/${ali}`,
      `/students/${ali}/parent-account`,
      '/subjects/x',
      '/complaints/x',
    ]) {
      expect((await as(adminTokens).del(path)).status, path).toBe(403);
      expect((await as(await login(app, teacher)).del(path)).status, path).toBe(403);
    }
  });

  it('deletes a teacher: signed out, off the list, username free, name kept for old records', async () => {
    const teacher = await createUser({
      username: 'aslam',
      fullName: 'Aslam',
      deviceCode: 'T01',
      assignedSectionIds: [school.s5A],
    });
    const tokens = await login(app, teacher);
    const res = await as(bossTokens).del(`/users/${teacher._id}`);
    expect(res.body.data).toEqual({ deleted: true, kept: true });

    expect((await as(tokens).get('/classes')).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/auth/refresh').send({ refreshToken: tokens.refreshToken }))
        .status,
    ).toBe(401);
    const list = (await as(bossTokens).get('/teachers')).body.data;
    expect(list.items).toHaveLength(0);
    expect(list.unassignedSections.map((s: { sectionId: string }) => s.sectionId)).toContain(
      school.s5A,
    );
    const names = (await as(bossTokens).get('/users')).body.data.items;
    expect(names.find((u: { _id: string }) => u._id === teacher._id)).toMatchObject({
      fullName: 'Aslam',
      isDeleted: true,
    });
    expect(
      (await as(bossTokens).patch(`/teachers/${teacher._id}`, { isActive: true })).status,
    ).toBe(404);
    expect((await as(bossTokens).del(`/users/${teacher._id}`)).status).toBe(404);

    // The username can be used again; the phone code cannot.
    const again = await as(bossTokens).post('/teachers', {
      fullName: 'New Aslam',
      username: 'aslam',
      password: PASSWORD,
      assignedSectionIds: [school.s5A],
      permissions: [],
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.deviceCode).toBe('T02');
  });

  it('deletes an Admin, but never a Super Admin', async () => {
    expect((await as(bossTokens).del(`/users/${school.admin._id}`)).status).toBe(200);
    expect((await as(adminTokens).get('/classes')).status).toBe(401);
    const admins = (await as(bossTokens).get('/admins')).body.data.items;
    expect(admins.map((a: { username: string }) => a.username)).toEqual(['boss']);

    expect((await as(bossTokens).del(`/users/${boss._id}`)).status).toBe(403);
    expect(await AuditLog.countDocuments({ action: 'USER_DELETE' })).toBe(1);
  });

  it('removes an unused class and tells the phones; refuses one with active students', async () => {
    const busy = await as(bossTokens).del(`/classes/${school.class5Id}`);
    expect(busy.status).toBe(409);
    expect(busy.body.error.message).toContain('2 active students');

    const { nextSince } = await pull(bossTokens, 0);
    const res = await as(bossTokens).del(`/classes/${school.class6Id}`);
    expect(res.body.data).toEqual({ deleted: true, kept: false });
    expect(await SchoolClass.exists({ _id: school.class6Id })).toBeNull();
    // Class 5 was promoting into the deleted class.
    expect((await SchoolClass.findById(school.class5Id))?.nextClassId).toBeNull();

    const { changes } = await pull(bossTokens, nextSince);
    expect(changes.deleted_records).toContainEqual(
      expect.objectContaining({ entity: 'classes', recordId: school.class6Id }),
    );
    // The kept copy never leaves the server.
    expect(changes.deleted_records!.every((r) => !('data' in r))).toBe(true);
  });

  it('keeps a class that old records name, and brings it back when it is made again', async () => {
    await Student.updateOne({ _id: ali }, { $set: { status: 'WITHDRAWN' } });
    await Student.updateOne({ _id: sara }, { $set: { status: 'WITHDRAWN' } });
    const res = await as(bossTokens).del(`/classes/${school.class5Id}`);
    expect(res.body.data).toEqual({ deleted: true, kept: true });
    const cls = await SchoolClass.findById(school.class5Id);
    expect(cls).toMatchObject({ isActive: false, isDeleted: true });
    expect((await as(bossTokens).patch(`/classes/${cls!._id}`, { isActive: true })).status).toBe(
      404,
    );

    const again = await as(bossTokens).post('/classes', {
      name: cls!.name,
      shortName: '5',
      sortOrder: 5,
      nextClassId: null,
      sections: ['A'],
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data).toMatchObject({ _id: school.class5Id, isActive: true });
    const sections = again.body.data.sections as { name: string; isDeleted?: boolean }[];
    expect(sections.filter((s) => !s.isDeleted).map((s) => s.name)).toEqual(['A']);
  });

  it('hides a deleted section with old records and frees its teacher and its letter', async () => {
    const teacher = await createUser({ assignedSectionIds: [school.s5A] });
    await Student.updateOne({ _id: ali }, { $set: { status: 'WITHDRAWN' } });
    await Student.updateOne({ _id: sara }, { $set: { status: 'WITHDRAWN' } });
    const path = `/classes/${school.class5Id}/sections`;
    expect((await as(bossTokens).del(`${path}/${school.s5A}`)).body.data.deleted).toBe(false);
    expect((await User.findById(teacher._id))?.assignedSectionIds).toEqual([]);
    const cls = await SchoolClass.findById(school.class5Id);
    expect(cls?.sections.id(school.s5A)).toMatchObject({ isActive: false, isDeleted: true });

    const again = await as(bossTokens).post(path, { name: 'A' });
    expect(again.status).toBe(201);
    expect((await SchoolClass.findById(school.class5Id))?.sections.id(school.s5A)).toMatchObject({
      isActive: true,
      isDeleted: false,
    });
  });

  it('deletes a wrongly entered student with everything about them', async () => {
    const parent = await parentOf(ali);
    const { id: examId } = await publishedExam();
    await publish(examId);
    await classTest();
    await AttendanceSheet.create({
      _id: randomUUID(),
      sessionId: school.sessionId,
      classId: school.class5Id,
      sectionId: school.s5A,
      date: todayString(),
      markedBy: boss._id,
      markedAt: new Date(),
      entries: [
        { studentId: ali, status: 'ABSENT' },
        { studentId: sara, status: 'PRESENT' },
      ],
      counts: { present: 1, absent: 1, total: 2 },
    });
    const { nextSince } = await pull(bossTokens, 0);

    const res = await as(bossTokens).del(`/students/${ali}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await Student.exists({ _id: ali })).toBeNull();
    expect(await Voucher.countDocuments({ studentId: ali })).toBe(0);
    expect(await ExamResult.countDocuments({ studentId: ali })).toBe(0);
    expect(await ExamResult.countDocuments({ studentId: sara })).toBe(1);
    const saved = await AttendanceSheet.findOne({ sectionId: school.s5A });
    expect(saved?.entries.map((e) => e.studentId)).toEqual([sara]);
    expect(saved?.counts).toMatchObject({ present: 1, absent: 0, total: 1 });
    // Their only child: the family login is closed too.
    expect((await as(parent).get('/parent/children')).status).toBe(401);

    const { changes } = await pull(bossTokens, nextSince);
    const gone = changes.deleted_records!.map((r) => `${r.entity as string}`);
    expect(gone).toEqual(expect.arrayContaining(['students', 'vouchers', 'marks', 'test_marks']));
    // A copy stays on the server.
    expect((await DeletedRecord.findOne({ entity: 'students' }).lean())?.data).toMatchObject({
      _id: ali,
    });
  });

  it('keeps a student the school took money from', async () => {
    const voucher = await Voucher.findOne({ studentId: ali });
    await collect(asAuthUser(school.admin), 1, ali, [{ voucherId: voucher!._id, amount: 100 }]);
    const res = await as(bossTokens).del(`/students/${ali}`);
    expect(res.status).toBe(409);
    expect(await Student.exists({ _id: ali })).not.toBeNull();
    expect(await Voucher.countDocuments({ studentId: ali })).toBeGreaterThan(0);
  });

  it('deletes unused sessions only', async () => {
    const made = await as(bossTokens).post('/sessions', { name: '2031-32' });
    expect((await as(bossTokens).del(`/sessions/${made.body.data._id}`)).status).toBe(200);
    expect((await as(bossTokens).del(`/sessions/${school.sessionId}`)).status).toBe(409);
  });

  it('deletes a subject, a complaint and a portal login', async () => {
    const parent = await parentOf(ali);
    const complaint = await as(parent).post('/parent/complaints', {
      studentId: ali,
      category: 'OTHER',
      subject: 'Bus',
      message: 'The bus is late.',
    });
    expect(complaint.status, JSON.stringify(complaint.body)).toBe(201);
    expect((await as(bossTokens).del(`/complaints/${complaint.body.data._id}`)).status).toBe(200);
    expect((await as(bossTokens).get('/complaints')).body.data.total).toBe(0);

    const { subject } = await publishedExam();
    expect((await as(bossTokens).del(`/subjects/${subject}`)).status).toBe(200);
    expect((await as(bossTokens).get('/subjects')).body.data).toHaveLength(0);
    const again = await as(bossTokens).post('/subjects', { name: 'english' });
    expect(again.body.data).toMatchObject({ _id: subject, name: 'english', active: true });

    expect((await as(bossTokens).del(`/students/${ali}/parent-account`)).status).toBe(200);
    expect((await as(parent).get('/parent/children')).status).toBe(401);
    const fresh = await as(bossTokens).post(`/students/${ali}/parent-account`);
    expect(fresh.body.data.created).toBe(true);
  });

  it('shows a parent only their own child’s submitted tests and published results', async () => {
    const parent = await parentOf(ali);
    await classTest();
    await classTest(false);
    const { id } = await publishedExam();
    const results = `/parent/children/${ali}/results`;

    const { data } = (await as(parent).get(`/parent/children/${ali}/tests`)).body;
    expect(data.average).toBe(75);
    expect(data.subjects).toHaveLength(1);
    expect(data.subjects[0].tests).toHaveLength(1);
    expect(data.subjects[0].tests[0]).toMatchObject({ obtained: 15, totalMarks: 20 });

    // Not before the school publishes.
    expect((await as(parent).get(results)).body.data).toEqual([]);
    expect((await as(parent).get(`${results}/${id}`)).status).toBe(404);
    await publish(id);
    const list = (await as(parent).get(results)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      exam: { name: 'Final Exam' },
      result: { studentId: ali, obtainedMarks: 78, percentage: 78, result: 'PASS' },
    });
    const card = (await as(parent).get(`${results}/${id}`)).body.data;
    expect(card).toMatchObject({ result: { studentId: ali }, exam: { status: 'PUBLISHED' } });
    expect(JSON.stringify(card)).not.toContain(sara);

    // Never another family's child.
    for (const path of ['tests', 'results', `results/${id}`]) {
      expect((await as(parent).get(`/parent/children/${sara}/${path}`)).status).toBe(404);
    }

    // The Super Admin deletes the published exam: gone for the parent; an Admin cannot.
    expect((await as(adminTokens).del(`/exams/${id}`)).status).toBe(409);
    expect((await as(bossTokens).del(`/exams/${id}`)).status).toBe(200);
    expect((await as(parent).get(results)).body.data).toEqual([]);
    expect((await as(parent).get(`${results}/${id}`)).status).toBe(404);
  });

  it('hides the position when the school does not print it', async () => {
    const parent = await parentOf(ali);
    const { id } = await publishedExam();
    await publish(id);
    const path = `/parent/children/${ali}/results`;
    expect((await as(parent).get(path)).body.data[0].result.classPosition).toBe(2);
    const settings = (await as(bossTokens).get('/result-settings')).body.data;
    await as(bossTokens).put('/result-settings', {
      card: { ...settings.card, showPosition: false },
    });
    expect((await as(parent).get(path)).body.data[0].result.classPosition).toBeNull();
  });
});
