import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { todayString } from '../../common/utils/dates.js';
import {
  admit,
  asAuthUser,
  bearer,
  createUser,
  login,
  resetDatabase,
  setupSchool,
  studentBody,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';

describe('teacher roles (permissions)', () => {
  let app: ReturnType<typeof createApp>;
  let admin: Tokens;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let teacherId: string;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    admin = await login(app, school.admin);
    const teacher = await createUser({ assignedSectionIds: [school.s5A] });
    teacherId = teacher._id;
  });

  const as = (tokens: Tokens) => ({
    get: (path: string) => request(app).get(path).set('Authorization', bearer(tokens)),
    post: (path: string, body: object) =>
      request(app).post(path).set('Authorization', bearer(tokens)).send(body),
    patch: (path: string, body: object) =>
      request(app).patch(path).set('Authorization', bearer(tokens)).send(body),
  });
  const grant = (permissions: object[]) =>
    as(admin).patch(`/api/v1/teachers/${teacherId}`, { permissions });
  const teacherLogin = () => login(app, { username: 'staff1', deviceCode: 'S1' });
  const sheet = (tokens: Tokens, sectionId: string) =>
    as(tokens).get(`/api/v1/attendance/sheet?sectionId=${sectionId}&date=${todayString()}`);

  it('checks the roles the Admin gives', async () => {
    // Attendance and fees need "all classes" or at least one class.
    expect((await grant([{ key: 'ATTENDANCE' }])).status).toBe(400);
    expect((await grant([{ key: 'FEES', allClasses: false, classIds: [] }])).status).toBe(400);
    // The same role twice.
    expect((await grant([{ key: 'VISITORS' }, { key: 'VISITORS' }])).status).toBe(400);
    // A class that does not exist.
    const missing = await grant([
      { key: 'ATTENDANCE', classIds: ['00000000-0000-4000-8000-000000000000'] },
    ]);
    expect(missing.status).toBeGreaterThanOrEqual(400);

    const ok = await grant([
      { key: 'ATTENDANCE', allClasses: false, classIds: [school.class6Id] },
      { key: 'VISITORS', allClasses: true, classIds: [school.class6Id] },
    ]);
    expect(ok.status).toBe(200);
    // Classes are kept only for attendance and fees.
    expect(ok.body.data.permissions).toEqual([
      { key: 'ATTENDANCE', allClasses: false, classIds: [school.class6Id] },
      { key: 'VISITORS', allClasses: false, classIds: [] },
    ]);
    const list = await as(admin).get('/api/v1/teachers');
    expect(list.body.data.items[0].permissions).toHaveLength(2);
  });

  it('opens only the modules and classes a teacher was given', async () => {
    let teacher = await teacherLogin();
    // No roles: own section only, no Admin modules.
    expect((await sheet(teacher, school.s5A)).status).toBe(200);
    expect((await sheet(teacher, school.s6A)).status).toBe(403);
    expect((await as(teacher).get('/api/v1/visitors?month=2026-12')).status).toBe(403);
    expect((await as(teacher).get('/api/v1/expenses?month=2026-12')).status).toBe(403);
    expect((await as(teacher).get('/api/v1/certificates')).status).toBe(403);
    expect(
      (
        await as(teacher).post(
          '/api/v1/students',
          studentBody({ classId: school.class5Id, sectionId: school.s5A }),
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await grant([
          { key: 'ATTENDANCE', allClasses: false, classIds: [school.class6Id] },
          { key: 'VISITORS' },
          { key: 'ADMISSION' },
        ])
      ).status,
    ).toBe(200);
    teacher = await teacherLogin();
    const me = await as(teacher).get('/api/v1/auth/me');
    expect(me.body.data.permissions.map((p: { key: string }) => p.key)).toEqual([
      'ATTENDANCE',
      'VISITORS',
      'ADMISSION',
    ]);

    // Attendance: own section plus every section of Class 6, nothing else.
    expect((await sheet(teacher, school.s5A)).status).toBe(200);
    expect((await sheet(teacher, school.s6A)).status).toBe(200);
    expect((await sheet(teacher, school.s5B)).status).toBe(403);

    expect((await as(teacher).get('/api/v1/visitors?month=2026-12')).status).toBe(200);
    expect((await as(teacher).get('/api/v1/expenses?month=2026-12')).status).toBe(403);
    const admitted = await as(teacher).post(
      '/api/v1/students',
      studentBody({ classId: school.class5Id, sectionId: school.s5B }, { fullName: 'Sara Khan' }),
    );
    expect(admitted.status).toBe(201);
    // Withdrawing stays with the Admin.
    const withdraw = await as(teacher).post(`/api/v1/students/${admitted.body.data._id}/withdraw`, {
      reason: 'Moved away',
      date: todayString(),
    });
    expect(withdraw.status).toBe(403);
  });

  it('lets a teacher collect fees for the classes given, or all classes', async () => {
    const other = await admit(asAuthUser(school.admin), {
      classId: school.class6Id,
      sectionId: school.s6A,
    });
    let teacher = await teacherLogin();
    expect((await as(teacher).get(`/api/v1/students/${other._id}`)).status).toBe(403);
    expect(
      (await as(teacher).get(`/api/v1/students?sectionId=${school.s6A}`)).body.data.items,
    ).toHaveLength(0);

    await grant([{ key: 'FEES', allClasses: true }]);
    teacher = await teacherLogin();
    expect((await as(teacher).get(`/api/v1/students/${other._id}`)).status).toBe(200);
    expect(
      (await as(teacher).get(`/api/v1/students?sectionId=${school.s6A}`)).body.data.items,
    ).toHaveLength(1);
    // Fees do not open attendance.
    expect((await sheet(teacher, school.s6A)).status).toBe(403);
  });
});
