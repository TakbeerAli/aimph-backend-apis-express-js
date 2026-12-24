import { z } from 'zod';
import { TEST_MARK_STATUS_VALUES, TEST_STATUS_VALUES, TEST_TYPE_VALUES } from './tests.models.js';

const id = z.string().min(1).max(64);
const ymd = z.iso.date();
const subjectName = z
  .string()
  .transform((v) => v.trim().replace(/\s+/g, ' '))
  .pipe(z.string().min(2, 'Subject: 2 to 40 characters.').max(40, 'Subject: 2 to 40 characters.'));
const totalMarks = z.number().int('Total marks must be a whole number.').min(1).max(500);
const topic = z
  .string()
  .transform((v) => v.trim().replace(/\s+/g, ' '))
  .pipe(z.string().max(60));

export const idParams = z.object({ id });
export const studentParams = z.object({ studentId: id });

export const createTestBody = z.object({
  /** Made on the phone (UUID v7): sending the same test twice creates it once. */
  _id: id.optional(),
  type: z.enum(TEST_TYPE_VALUES),
  classId: id,
  sectionId: id.nullable().default(null),
  subjectName,
  totalMarks,
  testDate: ymd.optional(),
  topic: topic.default(''),
});
export type CreateTestInput = z.infer<typeof createTestBody>;

export const updateTestBody = z.object({
  version: z.number().int().min(1),
  type: z.enum(TEST_TYPE_VALUES).optional(),
  classId: id.optional(),
  sectionId: id.nullable().optional(),
  subjectName: subjectName.optional(),
  totalMarks: totalMarks.optional(),
  testDate: ymd.optional(),
  topic: topic.optional(),
});
export type UpdateTestInput = z.infer<typeof updateTestBody>;

/** EMPTY: the box was cleared again ("not entered yet", never zero). */
export const markItem = z.object({
  _id: id.optional(),
  studentId: id,
  status: z.enum([...TEST_MARK_STATUS_VALUES, 'EMPTY']),
  obtained: z.number().nullable().default(null),
});
export type TestMarkItem = z.infer<typeof markItem>;
export const putMarksBody = z.array(markItem).min(1).max(300);

export const submitBody = z.object({
  /** "Mark absent and submit": students without marks are marked absent first. */
  markAbsent: z.boolean().default(false),
});

export const reasonBody = z.object({ reason: z.string().trim().min(3).max(250) });
export const deleteBody = z.object({ reason: z.string().trim().max(250).optional() });

export const correctMarkBody = z.object({
  studentId: id,
  status: z.enum(TEST_MARK_STATUS_VALUES),
  obtained: z.number().nullable().default(null),
  reason: z.string().trim().min(3).max(250),
});
export type CorrectTestMarkInput = z.infer<typeof correctMarkBody>;

export const testFilters = z.object({
  from: ymd.optional(),
  to: ymd.optional(),
  type: z.enum(TEST_TYPE_VALUES).optional(),
  classId: id.optional(),
  sectionId: id.optional(),
  subjectKey: z.string().trim().max(60).optional(),
  teacherId: id.optional(),
  status: z.enum(TEST_STATUS_VALUES).optional(),
});
export type TestFiltersInput = z.infer<typeof testFilters>;

export const listTestsQuery = testFilters.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListTestsQuery = z.infer<typeof listTestsQuery>;

export const classReportQuery = testFilters.extend({ classId: id });

/* ---------- Sync payloads ---------- */

export const saveTestPayload = createTestBody.extend({
  _id: id,
  version: z.number().int().min(1).optional(),
});
export const saveTestMarkPayload = markItem.extend({ testId: id });
export const submitTestPayload = submitBody.extend({ testId: id });
export const deleteTestPayload = z.object({ testId: id });
