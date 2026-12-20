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

describe('visitors', () => {
  let app: ReturnType<typeof createApp>;
  let admin: Tokens;
  let school: Awaited<ReturnType<typeof setupSchool>>;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    admin = await login(app, school.admin);
  });

  const as = (tokens: Tokens) => ({
    get: (path: string) => request(app).get(path).set('Authorization', bearer(tokens)),
    post: (path: string, body: object) =>
      request(app).post(path).set('Authorization', bearer(tokens)).send(body),
    patch: (path: string, body: object) =>
      request(app).patch(path).set('Authorization', bearer(tokens)).send(body),
  });

  it('records visits for a student or without one, lists and searches by month', async () => {
    const ali = await admit(asAuthUser(school.admin), {
      classId: school.class5Id,
      sectionId: school.s5A,
    });
    const visit = await as(admin).post('/api/v1/visitors', {
      visitorName: 'Ahmed Raza',
      phone: '0345-1112233',
      relation: 'Father',
      studentId: ali._id,
      reason: 'Met the class teacher about results',
      visitedAt: '2026-12-05T10:00:00+05:00',
    });
    expect(visit.status).toBe(201);
    expect(visit.body.data).toMatchObject({ studentName: 'Ali Raza', className: 'Class 5-A' });
    await as(admin).post('/api/v1/visitors', {
      visitorName: 'Inspector Khan',
      reason: 'Board inspection',
      visitedAt: '2026-12-06T11:00:00+05:00',
    });

    const dec = await as(admin).get('/api/v1/visitors?month=2026-12');
    expect(dec.body.data.items.map((v: { visitorName: string }) => v.visitorName)).toEqual([
      'Inspector Khan',
      'Ahmed Raza',
    ]);
    expect(
      (await as(admin).get('/api/v1/visitors?month=2026-12&q=ali')).body.data.items,
    ).toHaveLength(1);
    expect((await as(admin).get('/api/v1/visitors?month=2026-11')).body.data.items).toHaveLength(0);

    const edited = await as(admin).patch(`/api/v1/visitors/${visit.body.data._id}`, {
      studentId: null,
      studentName: 'Someone else',
    });
    expect(edited.body.data).toMatchObject({
      studentId: null,
      studentName: 'Someone else',
      className: '',
    });
    expect(
      (
        await request(app)
          .delete(`/api/v1/visitors/${visit.body.data._id}`)
          .set('Authorization', bearer(admin))
      ).status,
    ).toBe(200);
    expect((await as(admin).get('/api/v1/visitors?month=2026-12')).body.data.items).toHaveLength(1);
  });

  it('is for the Admin only and needs a name and reason', async () => {
    const teacher = await login(app, await createUser({ role: 'TEACHER' }));
    expect((await as(teacher).get('/api/v1/visitors?month=2026-12')).status).toBe(403);
    const bad = await as(admin).post('/api/v1/visitors', { visitorName: '', reason: '' });
    expect(Object.keys(bad.body.error.details.fields)).toEqual(['visitorName', 'reason']);
  });
});
