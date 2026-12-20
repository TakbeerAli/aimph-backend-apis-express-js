import { z } from 'zod';
import { feeMonthSchema } from '../../common/utils/dates.js';
import { ENTRY_TYPES } from './expenses.model.js';

export const entryIdParams = z.object({ id: z.string().min(1).max(64) });

export const createEntryBody = z.object({
  type: z.enum(ENTRY_TYPES),
  amount: z.number().int().min(1).max(100_000_000),
  category: z.string().trim().max(40).default(''),
  comment: z.string().trim().max(300).default(''),
  /** Date and time; the server uses "now" when it is left out. */
  at: z.iso.datetime({ offset: true }).optional(),
});
export type CreateEntryInput = z.infer<typeof createEntryBody>;

export const updateEntryBody = z
  .object({
    type: z.enum(ENTRY_TYPES),
    amount: z.number().int().min(1).max(100_000_000),
    category: z.string().trim().max(40),
    comment: z.string().trim().max(300),
    at: z.iso.datetime({ offset: true }),
  })
  .partial();
export type UpdateEntryInput = z.infer<typeof updateEntryBody>;

/** The entries of one month (Asia/Karachi), with totals. */
export const monthEntriesQuery = z.object({ month: feeMonthSchema });

/** Month-by-month totals of one calendar year. */
export const yearSummaryQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
});
