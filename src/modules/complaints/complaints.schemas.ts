import { z } from 'zod';
import { COMPLAINT_CATEGORIES, COMPLAINT_STATUSES } from './complaints.model.js';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);

export const complaintIdParams = z.object({ id: z.string().min(1).max(64) });

export const createComplaintBody = z.object({
  studentId: z.string().min(1).max(64),
  category: z.enum(COMPLAINT_CATEGORIES),
  subject: text(3, 100),
  message: text(5, 1000),
});
export type CreateComplaintInput = z.infer<typeof createComplaintBody>;

export const replyBody = z.object({
  message: text(1, 1000),
});

export const staffReplyBody = replyBody.extend({
  /** Staff may change the status with the same reply. */
  status: z.enum(COMPLAINT_STATUSES).optional(),
});
export type StaffReplyInput = z.infer<typeof staffReplyBody>;

export const statusBody = z.object({ status: z.enum(COMPLAINT_STATUSES) });

export const listComplaintsQuery = z.object({
  /** OPEN = open and in progress (everything not resolved). */
  status: z.enum(['ALL', 'OPEN', 'RESOLVED']).default('ALL'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type ListComplaintsQuery = z.infer<typeof listComplaintsQuery>;
