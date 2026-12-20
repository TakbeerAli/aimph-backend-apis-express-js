import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  bearer,
  createUser,
  login,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';

describe('income & expense', () => {
  let app: ReturnType<typeof createApp>;
  let admin: Tokens;
  let teacher: Tokens;

  beforeEach(async () => {
    await resetDatabase();
    app = createApp();
    const school = await setupSchool();
    admin = await login(app, school.admin);
    teacher = await login(app, await createUser({ role: 'TEACHER' }));
  });

  const add = (body: object) =>
    request(app).post('/api/v1/expenses').set('Authorization', bearer(admin)).send(body);
  const get = (path: string, tokens = admin) =>
    request(app).get(path).set('Authorization', bearer(tokens));

  it('adds income and expenses and totals them by month and year (school time)', async () => {
    expect(
      (
        await add({
          type: 'INCOME',
          amount: 10000,
          category: 'Donation',
          comment: 'From trust',
          at: '2026-12-05T10:00:00+05:00',
        })
      ).status,
    ).toBe(201);
    await add({
      type: 'EXPENSE',
      amount: 3000,
      category: 'Electricity',
      at: '2026-12-10T09:00:00+05:00',
    });
    await add({
      type: 'EXPENSE',
      amount: 500,
      category: 'electricity',
      at: '2026-12-11T09:00:00+05:00',
    });
    // 1 Jan 00:30 in Karachi is still 31 Dec in UTC: it belongs to January.
    const jan = await add({ type: 'EXPENSE', amount: 700, at: '2027-01-01T00:30:00+05:00' });
    await add({ type: 'EXPENSE', amount: 200, at: '2026-11-30T23:30:00+05:00' });

    const dec = await get('/api/v1/expenses?month=2026-12');
    expect(dec.status).toBe(200);
    expect(dec.body.data.entries).toHaveLength(3);
    expect(dec.body.data.totals).toEqual({ income: 10000, expense: 3500, balance: 6500 });
    expect(dec.body.data.byCategory).toEqual([
      { type: 'INCOME', category: 'Donation', amount: 10000 },
      { type: 'EXPENSE', category: 'Electricity', amount: 3500 },
    ]);
    expect((await get('/api/v1/expenses?month=2027-01')).body.data.totals.expense).toBe(700);

    const year = await get('/api/v1/expenses/summary?year=2026');
    expect(year.body.data.months).toHaveLength(12);
    expect(year.body.data.months[10]).toEqual({
      month: '2026-11',
      income: 0,
      expense: 200,
      balance: -200,
    });
    expect(year.body.data.months[11]).toEqual({
      month: '2026-12',
      income: 10000,
      expense: 3500,
      balance: 6500,
    });
    expect(year.body.data.totals).toEqual({ income: 10000, expense: 3700, balance: 6300 });

    // Edit and delete.
    const id = jan.body.data._id as string;
    const edited = await request(app)
      .patch(`/api/v1/expenses/${id}`)
      .set('Authorization', bearer(admin))
      .send({ amount: 900, comment: 'Plumber' });
    expect(edited.body.data).toMatchObject({ amount: 900, comment: 'Plumber' });
    expect(
      (await request(app).delete(`/api/v1/expenses/${id}`).set('Authorization', bearer(admin)))
        .status,
    ).toBe(200);
    expect((await get('/api/v1/expenses?month=2027-01')).body.data.entries).toHaveLength(0);
  });

  it('is for the Admin only and checks the amount', async () => {
    expect((await get('/api/v1/expenses?month=2026-12', teacher)).status).toBe(403);
    const bad = await add({ type: 'EXPENSE', amount: 0 });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.details.fields)).toEqual(['amount']);
  });
});
