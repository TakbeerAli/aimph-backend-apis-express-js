import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { addMonths, businessDayStart } from '../../common/utils/dates.js';
import { env } from '../../config/env.js';
import { Payment } from '../payments/payments.model.js';
import { COLLECTED_AMOUNT, COUNTED_PAYMENT } from '../reports/collection.js';
import { ExpenseEntry, type ExpenseEntryAttrs } from './expenses.model.js';
import type { CreateEntryInput, UpdateEntryInput } from './expenses.schemas.js';

export interface Totals {
  /** All money in: fee collection plus the book's income entries. */
  income: number;
  /** The fee collection part of income (counted from receipts, never entered by hand). */
  feeIncome: number;
  expense: number;
  /** income - expense (negative = more spent than received). */
  balance: number;
}

/** Fee collected on one school day. */
export interface FeeDay {
  date: string;
  amount: number;
  receipts: number;
}

/** byCategory label of the fee collection row. */
export const FEE_CATEGORY = 'Fee collection';

export interface MonthEntries {
  month: string;
  entries: ExpenseEntryAttrs[];
  totals: Totals;
  /** Fee collected per day of the month, newest first. */
  feeDays: FeeDay[];
  /**
   * Totals per category, biggest first. Empty category = "General". Fee collection is its
   * own row with `fees: true`.
   */
  byCategory: { type: 'INCOME' | 'EXPENSE'; category: string; amount: number; fees?: true }[];
}

export interface YearSummary {
  year: number;
  months: ({ month: string } & Totals)[];
  totals: Totals;
}

/** `income` here is the book's own income; fee collection is added to it. */
const totalsOf = (income: number, expense: number, feeIncome = 0): Totals => ({
  income: income + feeIncome,
  feeIncome,
  expense,
  balance: income + feeIncome - expense,
});

/*
 * Fee collection counts as income, read straight from the receipts with the same rules as
 * the collection reports (reversed receipts and refunds left out, school-time days). It is
 * never copied into the book, so a reversed or late-synced receipt is always right here.
 */
async function feeTotals(
  range: { $gte: Date; $lt: Date },
  format: '%Y-%m-%d' | '%Y-%m',
): Promise<{ key: string; amount: number; receipts: number }[]> {
  const rows = await Payment.aggregate<{ _id: string; amount: number; receipts: number }>([
    { $match: { ...COUNTED_PAYMENT, paidAt: range } },
    {
      $group: {
        _id: { $dateToString: { format, date: '$paidAt', timezone: env.TZ_BUSINESS } },
        amount: { $sum: COLLECTED_AMOUNT },
        receipts: { $sum: 1 },
      },
    },
    { $sort: { _id: -1 } },
  ]);
  return rows.map((r) => ({ key: r._id, amount: r.amount, receipts: r.receipts }));
}

/** The instants a school-time month starts and ends: [start, end). */
const monthRange = (month: string) => ({
  $gte: businessDayStart(`${month}-01`),
  $lt: businessDayStart(`${addMonths(month, 1)}-01`),
});

const monthFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: env.TZ_BUSINESS,
  year: 'numeric',
  month: '2-digit',
});

export async function createEntry(
  user: AuthUser,
  input: CreateEntryInput,
): Promise<ExpenseEntryAttrs> {
  const entry = await ExpenseEntry.create({
    ...input,
    at: input.at ? new Date(input.at) : new Date(),
    createdBy: user.id,
    createdByName: user.fullName,
  });
  await writeAudit(null, {
    action: 'LEDGER_ENTRY_CREATE',
    userId: user.id,
    entity: 'expense_entries',
    entityId: entry._id,
    after: { type: entry.type, amount: entry.amount, category: entry.category },
  });
  return entry.toObject();
}

async function entryOrThrow(id: string) {
  const entry = await ExpenseEntry.findOne({ _id: id, isDeleted: false });
  if (!entry) throw new AppError('NOT_FOUND', 'Entry not found.');
  return entry;
}

export async function updateEntry(
  user: AuthUser,
  id: string,
  input: UpdateEntryInput,
): Promise<ExpenseEntryAttrs> {
  const entry = await entryOrThrow(id);
  const before = { type: entry.type, amount: entry.amount, category: entry.category };
  if (input.type !== undefined) entry.type = input.type;
  if (input.amount !== undefined) entry.amount = input.amount;
  if (input.category !== undefined) entry.category = input.category;
  if (input.comment !== undefined) entry.comment = input.comment;
  if (input.at !== undefined) entry.at = new Date(input.at);
  await entry.save();
  await writeAudit(null, {
    action: 'LEDGER_ENTRY_UPDATE',
    userId: user.id,
    entity: 'expense_entries',
    entityId: entry._id,
    before,
    after: { type: entry.type, amount: entry.amount, category: entry.category },
  });
  return entry.toObject();
}

export async function deleteEntry(user: AuthUser, id: string): Promise<{ deleted: true }> {
  const entry = await entryOrThrow(id);
  entry.isDeleted = true;
  await entry.save();
  await writeAudit(null, {
    action: 'LEDGER_ENTRY_DELETE',
    userId: user.id,
    entity: 'expense_entries',
    entityId: entry._id,
    before: { type: entry.type, amount: entry.amount, category: entry.category },
  });
  return { deleted: true };
}

export async function monthEntries(month: string): Promise<MonthEntries> {
  const [entries, fees] = await Promise.all([
    ExpenseEntry.find({ isDeleted: false, at: monthRange(month) })
      .sort({ at: -1, _id: -1 })
      .lean(),
    feeTotals(monthRange(month), '%Y-%m-%d'),
  ]);
  const feeDays = fees
    .filter((d) => d.amount > 0)
    .map((d) => ({ date: d.key, amount: d.amount, receipts: d.receipts }));
  const feeIncome = feeDays.reduce((n, d) => n + d.amount, 0);
  let income = 0;
  let expense = 0;
  const byKey = new Map<string, { type: 'INCOME' | 'EXPENSE'; category: string; amount: number }>();
  for (const e of entries) {
    if (e.type === 'INCOME') income += e.amount;
    else expense += e.amount;
    const category = e.category || 'General';
    const key = `${e.type}:${category.toLowerCase()}`;
    const row = byKey.get(key) ?? { type: e.type, category, amount: 0 };
    row.amount += e.amount;
    // Entries are newest first: the label ends as the spelling used first.
    row.category = category;
    byKey.set(key, row);
  }
  const byCategory: MonthEntries['byCategory'] = [...byKey.values()];
  if (feeIncome > 0) {
    byCategory.push({ type: 'INCOME', category: FEE_CATEGORY, amount: feeIncome, fees: true });
  }
  return {
    month,
    entries,
    totals: totalsOf(income, expense, feeIncome),
    feeDays,
    byCategory: byCategory.sort((a, b) => b.amount - a.amount),
  };
}

export async function yearSummary(year: number): Promise<YearSummary> {
  const first = `${year}-01`;
  const range = {
    $gte: businessDayStart(`${first}-01`),
    $lt: businessDayStart(`${year + 1}-01-01`),
  };
  const [entries, fees] = await Promise.all([
    ExpenseEntry.find({ isDeleted: false, at: range }, { type: 1, amount: 1, at: 1 }).lean(),
    feeTotals(range, '%Y-%m'),
  ]);
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = addMonths(first, i);
    return {
      month,
      income: 0,
      expense: 0,
      feeIncome: fees.find((f) => f.key === month)?.amount ?? 0,
    };
  });
  for (const e of entries) {
    const row = months.find((m) => m.month === monthFormatter.format(e.at));
    if (!row) continue;
    if (e.type === 'INCOME') row.income += e.amount;
    else row.expense += e.amount;
  }
  const income = months.reduce((n, m) => n + m.income, 0);
  const expense = months.reduce((n, m) => n + m.expense, 0);
  const feeIncome = months.reduce((n, m) => n + m.feeIncome, 0);
  return {
    year,
    months: months.map((m) => ({
      month: m.month,
      ...totalsOf(m.income, m.expense, m.feeIncome),
    })),
    totals: totalsOf(income, expense, feeIncome),
  };
}
