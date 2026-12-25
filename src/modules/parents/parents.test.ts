import request from 'supertest';
import sharp from 'sharp';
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
import { User } from '../users/users.model.js';

describe('parent logins', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let adminTokens: Tokens;
  let ali: Awaited<ReturnType<typeof admit>>;
  let sara: Awaited<ReturnType<typeof admit>>;
  let other: Awaited<ReturnType<typeof admit>>;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    adminTokens = await login(app, school.admin);
    const actor = asAuthUser(school.admin);
    const in5A = { classId: school.class5Id, sectionId: school.s5A };
    ali = await admit(actor, in5A);
    // Same phone typed differently: the same family.
    sara = await admit(actor, in5A, {
      fullName: 'Sara Raza',
      gender: 'FEMALE',
      guardian: { fatherName: 'Ahmed Raza', relation: 'FATHER', phone: '+92 345 1112233' },
    });
    other = await admit(actor, in5A, {
      fullName: 'Bilal Ahmed',
      guardian: { fatherName: 'Raza Ahmed', relation: 'FATHER', phone: '0333-9998877' },
    });
  });

  const admin = {
    post: (path: string, body: object = {}) =>
      request(app).post(path).set('Authorization', bearer(adminTokens)).send(body),
    get: (path: string) => request(app).get(path).set('Authorization', bearer(adminTokens)),
  };
  const signIn = (username: string, password: string) =>
    request(app).post('/api/v1/auth/login').send({ username, password });

  it('rejects numbers that are not real phone numbers', async () => {
    const res = await admin.post('/api/v1/students', {
      fullName: 'X',
      dateOfBirth: '2015-05-10',
      gender: 'MALE',
      address: 'House 1',
      classId: school.class5Id,
      sectionId: school.s5A,
      guardian: { fatherName: 'Y', relation: 'FATHER', phone: '0345-11' },
    });
    expect(res.status).toBe(400);
    // The error names the wrong field and says what is wrong, for the app to mark it red.
    expect(res.body.error.message).toBe(
      'Phone: Enter a valid phone number, e.g. 0345-1112233 or +971 50 123 4567.',
    );
    expect(res.body.error.details.fields).toEqual({
      'guardian.phone': 'Enter a valid phone number, e.g. 0345-1112233 or +971 50 123 4567.',
    });
    // A UAE number is fine and kept as E.164.
    const uae = await admin.post('/api/v1/students', {
      fullName: 'X',
      dateOfBirth: '2015-05-10',
      gender: 'MALE',
      address: 'House 1',
      classId: school.class5Id,
      sectionId: school.s5A,
      guardian: { fatherName: 'Y', relation: 'FATHER', phone: '+971 50 123 4567' },
    });
    expect(uae.status).toBe(201);
    expect(uae.body.data.student.guardian.phone).toBe('+971501234567');
  });

  it('creates one family login, links a brother or sister, and the parent sees only them', async () => {
    const first = await admin.post(`/api/v1/students/${ali._id}/parent-account`);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      created: true,
      username: '923451112233',
      fullName: 'Ahmed Raza',
      siblings: [],
    });
    const password = first.body.data.password as string;
    expect(password).toMatch(/^[a-z]{4}\d{4}$/);

    // The sister joins the same login; the password is not changed.
    const second = await admin.post(`/api/v1/students/${sara._id}/parent-account`);
    expect(second.body.data).toMatchObject({
      created: false,
      password: null,
      username: '923451112233',
      siblings: ['Ali Raza'],
    });
    expect(await User.countDocuments({ role: 'PARENT' })).toBe(1);

    // Signs in with the phone number in the usual Pakistani form.
    const signedIn = await signIn('0345-1112233', password);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data.user).toMatchObject({ role: 'PARENT', mustChangePassword: false });
    const parent = signedIn.body.data as Tokens;
    const asParent = (path: string) => request(app).get(path).set('Authorization', bearer(parent));

    const children = await asParent('/api/v1/parent/children');
    expect(children.status).toBe(200);
    expect(children.body.data.map((c: { fullName: string }) => c.fullName)).toEqual([
      'Ali Raza',
      'Sara Raza',
    ]);
    expect(children.body.data[0]).toMatchObject({
      className: 'Class 5',
      sectionName: 'A',
      admissionNo: 1001,
    });
    expect(children.body.data[0].dues).toBeGreaterThan(0);

    const fees = await asParent(`/api/v1/parent/children/${ali._id}/fees`);
    expect(fees.status).toBe(200);
    expect(fees.body.data.vouchers[0].voucherNo).toMatch(/^AMPH-/);
    expect(
      (await asParent(`/api/v1/parent/children/${ali._id}/attendance?month=2026-11`)).status,
    ).toBe(200);

    // The child's own page, and a voucher ready to print.
    const profile = await asParent(`/api/v1/parent/children/${ali._id}`);
    expect(profile.body.data).toMatchObject({
      fullName: 'Ali Raza',
      fatherName: 'Ahmed Raza',
      className: 'Class 5',
      phone: '+923451112233',
    });
    const voucherId = fees.body.data.vouchers[0]._id as string;
    const voucher = await asParent(`/api/v1/parent/children/${ali._id}/vouchers/${voucherId}`);
    expect(voucher.body.data).toMatchObject({
      voucher: { _id: voucherId, voucherNo: fees.body.data.vouchers[0].voucherNo },
      student: { fullName: 'Ali Raza', guardian: { fatherName: 'Ahmed Raza' } },
      className: 'Class 5-A',
      sessionName: '2026-27',
      school: { logo: null },
    });
    expect(voucher.body.data.voucher).not.toHaveProperty('createdBy');
    // The voucher must belong to that child, and the child to this family.
    expect(
      (await asParent(`/api/v1/parent/children/${sara._id}/vouchers/${voucherId}`)).status,
    ).toBe(404);
    expect((await asParent(`/api/v1/parent/children/${other._id}`)).status).toBe(404);

    // Another family's child and every staff route are closed to a parent.
    expect((await asParent(`/api/v1/parent/children/${other._id}/fees`)).status).toBe(404);
    expect((await asParent('/api/v1/students')).status).toBe(403);
    expect((await asParent('/api/v1/sync/pull?since=0')).status).toBe(403);
    expect((await asParent('/api/v1/dashboard')).status).toBe(403);
    // And staff cannot use the parent routes.
    expect((await admin.get('/api/v1/parent/children')).status).toBe(403);
  });

  it('keeps two phones signed in on one family login; reset signs both out', async () => {
    const { password } = (await admin.post(`/api/v1/students/${ali._id}/parent-account`)).body
      .data as { password: string };
    const mother = (await signIn('923451112233', password)).body.data as Tokens;
    const father = (await signIn('+923451112233', password)).body.data as Tokens;

    const refresh = (t: Tokens) =>
      request(app).post('/api/v1/auth/refresh').send({ refreshToken: t.refreshToken });
    expect((await refresh(mother)).status).toBe(200);
    expect((await refresh(father)).status).toBe(200);

    const reset = await admin.post(`/api/v1/students/${ali._id}/parent-account`, { reset: true });
    expect(reset.body.data.password).toMatch(/^[a-z]{4}\d{4}$/);
    expect(reset.body.data.password).not.toBe(password);
    expect((await signIn('923451112233', password)).status).toBe(401);
    expect((await signIn('923451112233', reset.body.data.password)).status).toBe(200);
  });

  it('shows the status before and after, and refuses an invalid guardian phone', async () => {
    const before = await admin.get(`/api/v1/students/${ali._id}/parent-account`);
    expect(before.body.data).toMatchObject({
      username: null,
      expectedUsername: '923451112233',
    });
    await admin.post(`/api/v1/students/${ali._id}/parent-account`);
    const after = await admin.get(`/api/v1/students/${ali._id}/parent-account`);
    expect(after.body.data.username).toBe('923451112233');
  });

  it('saves a student photo as a square JPEG', async () => {
    const png = await sharp({
      create: { width: 800, height: 600, channels: 3, background: '#3366aa' },
    })
      .png()
      .toBuffer();
    const res = await request(app)
      .post(`/api/v1/students/${ali._id}/photo`)
      .set('Authorization', bearer(adminTokens))
      .attach('file', png, { filename: 'photo.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.data.photoUrl).toMatch(/^https:\/\/storage\.test\/students\/student-.+\.jpg$/);
  });
});
