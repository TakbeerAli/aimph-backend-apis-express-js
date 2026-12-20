import { z } from 'zod';
import { feeMonthSchema } from '../../common/utils/dates.js';

export const visitorIdParams = z.object({ id: z.string().min(1).max(64) });

const fields = {
  visitorName: z.string().trim().min(2).max(80),
  phone: z.string().trim().max(30),
  relation: z.string().trim().max(40),
  /** Pick a student from the records, or leave empty (then studentName may be typed). */
  studentId: z.string().min(1).max(64).nullable(),
  studentName: z.string().trim().max(80),
  reason: z.string().trim().min(3).max(300),
  visitedAt: z.iso.datetime({ offset: true }),
};

export const createVisitorBody = z.object({
  ...fields,
  phone: fields.phone.default(''),
  relation: fields.relation.default(''),
  studentId: fields.studentId.default(null),
  studentName: fields.studentName.default(''),
  /** The server uses "now" when it is left out. */
  visitedAt: fields.visitedAt.optional(),
});
export type CreateVisitorInput = z.infer<typeof createVisitorBody>;

export const updateVisitorBody = z.object(fields).partial();
export type UpdateVisitorInput = z.infer<typeof updateVisitorBody>;

export const listVisitorsQuery = z.object({
  month: feeMonthSchema,
  /** Search by visitor, student, phone or reason. */
  q: z.string().trim().max(60).optional(),
});
export type ListVisitorsQuery = z.infer<typeof listVisitorsQuery>;
