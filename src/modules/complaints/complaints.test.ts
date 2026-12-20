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

describe('complaints', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let adminTokens: Tokens;
  let parentTokens: Tokens;
  let teacher5A: Tokens;
  let teacher5B: Tokens;
  let ali: Awaited<ReturnType<typeof admit>>;
  let other: Awaited<ReturnType<typeof admit>>;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    adminTokens = await login(app, school.admin);
    const actor = asAuthUser(school.admin);
    ali = await admit(actor, { classId: school.class5Id, sectionId: school.s5A });
    other = await admit(
      actor,
      { classId: school.class5Id, sectionId: school.s5B },
      {
        fullName: 'Bilal Ahmed',
        guardian: { fatherName: 'Raza Ahmed', relation: 'FATHER', phone: '0333-9998877' },
      },
    );
    const account = await request(app)
      .post(`/api/v1/students/${ali._id}/parent-account`)
      .set('Authorization', bearer(adminTokens));
    const { username, password } = account.body.data as { username: string; password: string };
    parentTokens = (await request(app).post('/api/v1/auth/login').send({ username, password })).body
      .data as Tokens;
    teacher5A = await login(
      app,
      await createUser({
        role: 'TEACHER',
        username: 't5a',
        deviceCode: 'S1',
        assignedSectionIds: [school.s5A],
      }),
    );
    teacher5B = await login(
      app,
      await createUser({
        role: 'TEACHER',
        username: 't5b',
        deviceCode: 'S2',
        assignedSectionIds: [school.s5B],
      }),
    );
  });

  const as = (tokens: Tokens) => ({
    get: (path: string) => request(app).get(path).set('Authorization', bearer(tokens)),
    post: (path: string, body: object = {}) =>
      request(app).post(path).set('Authorization', bearer(tokens)).send(body),
    patch: (path: string, body: object = {}) =>
      request(app).patch(path).set('Authorization', bearer(tokens)).send(body),
  });

  const write = () =>
    as(parentTokens).post('/api/v1/parent/complaints', {
      studentId: ali._id,
      category: 'STUDIES',
      subject: 'Homework',
      message: 'Too much homework every day.',
    });

  it('a parent writes a complaint; the admin and the class teacher see it, others do not', async () => {
    const res = await write();
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      studentName: 'Ali Raza',
      className: 'Class 5-A',
      status: 'OPEN',
      replies: [],
    });
    const id = res.body.data._id as string;

    // Only their own children.
    const notMine = await as(parentTokens).post('/api/v1/parent/complaints', {
      studentId: other._id,
      category: 'FEES',
      subject: 'Fees',
      message: 'Something about fees.',
    });
    expect(notMine.status).toBe(404);

    const adminList = await as(adminTokens).get('/api/v1/complaints?status=OPEN');
    expect(adminList.body.data.total).toBe(1);
    expect(adminList.body.data.openCount).toBe(1);
    expect((await as(teacher5A).get('/api/v1/complaints')).body.data.total).toBe(1);
    expect((await as(teacher5B).get('/api/v1/complaints')).body.data.total).toBe(0);
    expect((await as(teacher5B).get(`/api/v1/complaints/${id}`)).status).toBe(404);

    // The teacher replies: it moves to In progress; the parent sees the reply.
    const reply = await as(teacher5A).post(`/api/v1/complaints/${id}/replies`, {
      message: 'I will reduce it.',
    });
    expect(reply.status).toBe(200);
    expect(reply.body.data.status).toBe('IN_PROGRESS');
    const seen = await as(parentTokens).get(`/api/v1/parent/complaints/${id}`);
    expect(seen.body.data.replies).toMatchObject([
      { byRole: 'TEACHER', message: 'I will reduce it.' },
    ]);

    // The admin resolves; a parent reply opens it again.
    const resolved = await as(adminTokens).patch(`/api/v1/complaints/${id}/status`, {
      status: 'RESOLVED',
    });
    expect(resolved.body.data.status).toBe('RESOLVED');
    expect(resolved.body.data.resolvedAt).toBeTruthy();
    expect((await as(adminTokens).get('/api/v1/complaints?status=OPEN')).body.data.total).toBe(0);
    const again = await as(parentTokens).post(`/api/v1/parent/complaints/${id}/replies`, {
      message: 'Still too much.',
    });
    expect(again.body.data.status).toBe('OPEN');
    expect(again.body.data.resolvedAt).toBeNull();
  });

  it('parents cannot use staff routes and staff cannot use parent routes', async () => {
    expect((await as(parentTokens).get('/api/v1/complaints')).status).toBe(403);
    expect((await as(adminTokens).get('/api/v1/parent/complaints')).status).toBe(403);
    const bad = await as(parentTokens).post('/api/v1/parent/complaints', {
      studentId: ali._id,
      category: 'STUDIES',
      subject: 'x',
      message: 'y',
    });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.details.fields)).toEqual(['subject', 'message']);
  });
});
