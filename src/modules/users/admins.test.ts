import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  admit,
  asAuthUser,
  bearer,
  createUser,
  login,
  PASSWORD,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { AuditLog } from '../../common/audit.js';
import { userScopes } from '../../common/middleware/auth.js';
import { adminsWith, type AdminFeature } from '../../common/permissions.js';
import { runTool, TOOL_SPECS, toolsFor } from '../assistant/assistant.tools.js';
import { User, type UserDoc } from './users.model.js';

const api = '/api/v1';

describe('Super Admin and Admin features', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let boss: UserDoc;
  let bossTokens: Tokens;
  let adminTokens: Tokens;
  let ali: Awaited<ReturnType<typeof admit>>;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    school = await setupSchool();
    boss = await createUser({ role: 'ADMIN', username: 'boss', deviceCode: 'SA' });
    await User.updateOne({ _id: boss._id }, { isSuperAdmin: true });
    bossTokens = await login(app, boss);
    adminTokens = await login(app, school.admin);
    ali = await admit(asAuthUser(school.admin), {
      classId: school.class5Id,
      sectionId: school.s5A,
    });
  });

  const as = (tokens: Tokens) => ({
    get: (path: string) =>
      request(app)
        .get(api + path)
        .set('Authorization', bearer(tokens)),
    post: (path: string, body: object = {}) =>
      request(app)
        .post(api + path)
        .set('Authorization', bearer(tokens))
        .send(body),
    patch: (path: string, body: object) =>
      request(app)
        .patch(api + path)
        .set('Authorization', bearer(tokens))
        .send(body),
  });

  /** An Admin made by the Super Admin, signed in. */
  const limited = async (features: AdminFeature[] | null, username = 'office') => {
    const res = await as(bossTokens).post('/admins', {
      fullName: 'Office Admin',
      username,
      password: PASSWORD,
      features,
    });
    expect(res.status).toBe(201);
    const user = res.body.data as { _id: string; deviceCode: string };
    const tokens = await login(app, { username, deviceCode: user.deviceCode });
    return { user, tokens };
  };

  it('only the Super Admin sees and makes Admins; codes follow A2, A3', async () => {
    expect((await as(adminTokens).get('/admins')).status).toBe(403);
    const body = { fullName: 'X', username: 'xyz', password: PASSWORD, features: null };
    expect((await as(adminTokens).post('/admins', body)).status).toBe(403);

    const first = await limited(['FEES', 'STUDENTS', 'FEES']);
    const second = await limited(null, 'second');
    expect(first.user).toMatchObject({
      role: 'ADMIN',
      deviceCode: 'A2',
      isSuperAdmin: false,
      adminFeatures: ['STUDENTS', 'FEES'],
      mustChangePassword: true,
    });
    expect(second.user).toMatchObject({ deviceCode: 'A3', adminFeatures: null });

    const list = await as(bossTokens).get('/admins');
    expect(list.body.data.items.map((u: UserDoc) => u.username)).toEqual([
      'boss',
      'admin',
      'office',
      'second',
    ]);
    expect(JSON.stringify(list.body)).not.toMatch(/passwordHash|portalPassword|sessionHashes/);
    expect(await AuditLog.countDocuments({ action: 'ADMIN_CREATE' })).toBe(2);
  });

  it('nobody can become Super Admin through the API', async () => {
    const res = await as(bossTokens).post('/admins', {
      fullName: 'Sneaky',
      username: 'sneaky',
      password: PASSWORD,
      features: null,
      isSuperAdmin: true,
    });
    expect(res.body.data.isSuperAdmin).toBe(false);
    await as(bossTokens).patch(`/admins/${res.body.data._id}`, {
      fullName: 'Sneaky 2',
      isSuperAdmin: true,
    });
    expect((await User.findById(res.body.data._id))?.isSuperAdmin).toBe(false);
  });

  it('refuses an empty list, unknown features and used usernames', async () => {
    const body = { fullName: 'X', username: 'xyz', password: PASSWORD };
    expect((await as(bossTokens).post('/admins', { ...body, features: [] })).status).toBe(400);
    expect((await as(bossTokens).post('/admins', { ...body, features: ['ALL'] })).status).toBe(400);
    expect((await as(bossTokens).post('/admins', body)).status).toBe(400);
    const used = await as(bossTokens).post('/admins', {
      ...body,
      username: 'admin',
      features: null,
    });
    expect(used.status).toBe(409);
  });

  it('an Admin with every feature (all Admins from before) keeps full access', async () => {
    for (const path of [
      '/payments',
      '/vouchers',
      '/tests',
      '/exams',
      '/complaints',
      '/setup/status',
    ]) {
      expect([path, (await as(adminTokens).get(path)).status]).toEqual([path, 200]);
    }
    const me = await as(adminTokens).get('/auth/me');
    expect(me.body.data).toMatchObject({ isSuperAdmin: false, adminFeatures: null });
  });

  /** One read for each feature. */
  const READS: [AdminFeature, string][] = [
    ['STUDENTS', '/students/ID/record'],
    ['PARENT_LOGINS', '/students/ID/parent-account'],
    ['ATTENDANCE', '/attendance/not-marked?from=2026-11-01&to=2026-11-02'],
    ['FEES', '/payments'],
    ['EXPENSES', '/expenses?month=2026-11'],
    ['CERTIFICATES', '/certificates'],
    ['RESULTS', '/exams'],
    ['TESTS', '/tests'],
    ['COMPLAINTS', '/complaints'],
    ['VISITORS', '/visitors?month=2026-11'],
    ['SETTINGS', '/setup/status'],
  ];

  it('each feature opens its own module and nothing else', async () => {
    for (const [index, [feature]] of READS.entries()) {
      const { tokens } = await limited([feature], `user${index}`);
      const statuses = await Promise.all(
        READS.map(async ([, path]) => (await as(tokens).get(path.replace('ID', ali._id))).status),
      );
      expect([feature, statuses]).toEqual([
        feature,
        READS.map(([other]) => (other === feature ? 200 : 403)),
      ]);
    }
  });

  it('reads every screen needs stay open; changes need the feature', async () => {
    const { tokens } = await limited(['VISITORS']);
    for (const path of [
      '/classes',
      '/sessions',
      '/settings',
      '/students',
      '/teachers',
      '/dashboard',
    ]) {
      expect([path, (await as(tokens).get(path)).status]).toEqual([path, 200]);
    }
    const refused = await Promise.all([
      as(tokens).post('/classes', {}),
      as(tokens).post('/sessions', {}),
      as(tokens).patch('/settings', {}),
      as(tokens).post('/teachers', {}),
      as(tokens).post('/students', {}),
      as(tokens).patch(`/students/${ali._id}`, {}),
      as(tokens).post('/calendar/events', {}),
      as(tokens).post(`/students/${ali._id}/parent-account/show-password`),
      as(tokens).post('/assistant/chat', {}),
    ]);
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 403));
  });

  it('hides fee figures without FEES: dashboard, student list and record', async () => {
    const { tokens } = await limited(['STUDENTS']);
    const all = (await as(adminTokens).get('/dashboard')).body.data;
    expect(all.totalPending).toBeGreaterThan(0);
    const mine = (await as(tokens).get('/dashboard')).body.data;
    expect(mine).toMatchObject({ totalPending: 0, defaulters: 0, recentPayments: [] });
    expect(mine.activeStudents).toBe(all.activeStudents);

    const list = (await as(tokens).get('/students')).body.data.items[0];
    expect(list).not.toHaveProperty('currentDues');
    const record = (await as(tokens).get(`/students/${ali._id}/record`)).body.data;
    expect(record.fees.totals.generated).toBe(0);
    expect(record.hiddenParts).toContain('FEES');
    expect(record.student.fullName).toBe('Ali Raza');
    const full = (await as(adminTokens).get(`/students/${ali._id}/record`)).body.data;
    expect(full.fees.totals.generated).toBeGreaterThan(0);
    expect(full.hiddenParts).toEqual([]);
  });

  it('a limited Admin cannot take over other accounts', async () => {
    const teacher = await createUser({ username: 'staff1', deviceCode: 'S1' });
    const { user, tokens } = await limited(['TEACHERS']);
    const reset = (tokensOf: Tokens, base: string, id: string) =>
      as(tokensOf).post(`${base}/${id}/reset-password`, { newPassword: 'taken-over-1' });

    for (const base of ['/users', '/teachers']) {
      expect((await reset(tokens, base, boss._id)).status).toBe(403);
      expect((await reset(tokens, base, school.admin._id)).status).toBe(403);
      expect((await as(tokens).post(`${base}/${boss._id}/sign-out`)).status).toBe(403);
      // Not even an Admin with every feature, and nobody resets the Super Admin.
      expect((await reset(adminTokens, base, user._id)).status).toBe(403);
      expect((await reset(bossTokens, base, boss._id)).status).toBe(403);
    }
    expect((await as(tokens).patch(`/teachers/${user._id}`, { fullName: 'Me' })).status).toBe(403);
    expect((await as(bossTokens).patch(`/admins/${boss._id}`, { isActive: false })).status).toBe(
      403,
    );
    expect((await as(bossTokens).patch(`/admins/${teacher._id}`, { isActive: false })).status).toBe(
      404,
    );

    // What they may do.
    expect((await reset(tokens, '/teachers', teacher._id)).status).toBe(200);
    expect((await reset(bossTokens, '/users', user._id)).status).toBe(200);
    // Without TEACHERS, teachers are out of reach too.
    const other = await limited(['PARENT_LOGINS'], 'portal');
    expect((await reset(other.tokens, '/users', teacher._id)).status).toBe(403);
  });

  it('changed features work at once, and the phone is told to start again', async () => {
    const { user, tokens } = await limited(['FEES']);
    const pull = (since: number) => as(tokens).get(`/sync/pull?since=${since}&limit=500`);
    const first = (await pull(0)).body.data;
    expect(first.changes.vouchers.length).toBeGreaterThan(0);
    expect(first.resetRequired).toBe(false);
    expect(first.changes.users[0]).not.toHaveProperty('sessionHashes');
    expect((await pull(first.nextSince)).body.data.resetRequired).toBe(false);

    const changed = await as(bossTokens).patch(`/admins/${user._id}`, { features: ['VISITORS'] });
    expect(changed.body.data.adminFeatures).toEqual(['VISITORS']);
    expect((await as(tokens).get('/payments')).status).toBe(403);
    const next = (await pull(first.nextSince)).body.data;
    expect(next.resetRequired).toBe(true);
    const again = (await pull(0)).body.data;
    expect(again.changes.vouchers).toEqual([]);
    expect(again.changes.payments).toEqual([]);
    expect(again.changes.students).toHaveLength(1);
    expect(again.changes.users[0].adminFeatures).toEqual(['VISITORS']);
    expect((await pull(again.nextSince)).body.data.resetRequired).toBe(false);

    // Saving a name only does not make the phone start again.
    await as(bossTokens).patch(`/admins/${user._id}`, { fullName: 'New Name' });
    expect((await pull(again.nextSince)).body.data.resetRequired).toBe(false);
  });

  it('sync push follows the features too', async () => {
    const { tokens } = await limited(['VISITORS']);
    const res = await as(tokens).post('/sync/push', {
      operations: [
        { opId: randomUUID(), type: 'CREATE_PAYMENT', payload: {} },
        { opId: randomUUID(), type: 'SAVE_ATTENDANCE', payload: {} },
        { opId: randomUUID(), type: 'DELETE_TEST', payload: {} },
        { opId: randomUUID(), type: 'UPDATE_STUDENT', payload: {} },
      ],
    });
    expect(res.body.data.results.map((r: { errorCode: string }) => r.errorCode)).toEqual([
      'FORBIDDEN',
      'FORBIDDEN',
      'FORBIDDEN',
      'FORBIDDEN',
    ]);
  });

  it('switching an Admin off signs them out', async () => {
    const { user, tokens } = await limited(null);
    await as(bossTokens).patch(`/admins/${user._id}`, { isActive: false });
    expect((await as(tokens).get('/dashboard')).status).toBe(401);
  });

  it('notifies and answers (assistant) only within the features', async () => {
    const { user } = await limited(['VISITORS', 'ASSISTANT']);
    const names = async (feature: AdminFeature) =>
      (await User.find(adminsWith(feature)).sort({ username: 1 })).map((u) => u.username);
    expect(await names('FEES')).toEqual(['admin', 'boss']);
    expect(await names('VISITORS')).toEqual(['admin', 'boss', 'office']);

    const doc = (await User.findById(user._id))!;
    const me = { ...asAuthUser(doc), ...(await userScopes(doc)) };
    expect(toolsFor(asAuthUser(school.admin))).toHaveLength(TOOL_SPECS.length);
    expect(toolsFor(me).map((t) => t.name)).toEqual([
      'visitors',
      'calendar_and_certificates',
      'school_overview',
    ]);
    const overview = (await runTool(me, 'school_overview', {})) as object;
    expect(overview).toHaveProperty('visitorsToday');
    expect(JSON.stringify(overview)).not.toMatch(/fee|dues|attendance|complaints/i);
    expect(await runTool(me, 'defaulters', {})).toHaveProperty('error');
    expect(
      await runTool(me, 'calendar_and_certificates', { about: 'certificates' }),
    ).toHaveProperty('error');
    const { user: clerk } = await limited(['STUDENTS'], 'clerk');
    const clerkDoc = (await User.findById(clerk._id))!;
    const details = await runTool(asAuthUser(clerkDoc), 'student_details', { student: 'Ali Raza' });
    expect(details).toMatchObject({ name: 'Ali Raza' });
    expect(details).not.toHaveProperty('fees');
  });

  describe('student portal password', () => {
    const path = () => `/students/${ali._id}/parent-account`;
    const show = (tokens = adminTokens) => as(tokens).post(`${path()}/show-password`);

    it('can be looked up until the parent chooses their own', async () => {
      expect((await show()).status).toBe(404);
      const made = (await as(adminTokens).post(path())).body.data;
      expect((await show()).body.data).toEqual({
        username: '923451112233',
        password: made.password,
      });
      // Encrypted in the database, and in no other answer.
      const stored = await User.findOne({ role: 'PARENT' }).select('+portalPassword');
      expect(stored?.portalPassword).toBeTruthy();
      expect(stored?.portalPassword).not.toContain(made.password);
      expect(JSON.stringify(stored)).not.toContain('portalPassword');
      expect((await as(adminTokens).get(path())).body.data).not.toHaveProperty('password');

      const signIn = await request(app)
        .post(`${api}/auth/login`)
        .send({ username: '923451112233', password: made.password });
      expect(JSON.stringify(signIn.body)).not.toContain('portalPassword');
      const changed = await as(signIn.body.data as Tokens).post('/auth/change-password', {
        currentPassword: made.password,
        newPassword: 'my-own-secret',
      });
      expect(changed.status).toBe(200);
      expect((await show()).body.data.password).toBeNull();

      // A new one can be seen again.
      const again = (await as(adminTokens).post(path(), { reset: true })).body.data;
      expect((await show()).body.data.password).toBe(again.password);
      expect(await AuditLog.countDocuments({ action: 'PORTAL_PASSWORD_VIEW' })).toBe(3);
    });

    it('needs the PARENT_LOGINS feature; old logins show no password', async () => {
      await as(adminTokens).post(path());
      const clerk = await limited(['STUDENTS'], 'clerk');
      expect((await show(clerk.tokens)).status).toBe(403);
      const portal = await limited(['PARENT_LOGINS'], 'portal');
      expect((await show(portal.tokens)).body.data.password).toBeTruthy();
      await User.updateOne({ role: 'PARENT' }, { portalPassword: null });
      expect((await show()).body.data.password).toBeNull();
      await User.updateOne({ role: 'PARENT' }, { portalPassword: 'damaged' });
      expect((await show()).body.data.password).toBeNull();
    });
  });
});
