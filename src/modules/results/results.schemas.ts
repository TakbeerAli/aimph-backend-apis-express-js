import { z } from 'zod';
import { REPORT_TYPES } from './results.engine.js';
import { EXAM_TYPES, MARK_STATUSES } from './results.models.js';

const id = z.string().min(1).max(64);
const ymd = z.iso.date();

export const idParams = z.object({ id });
export const examStudentParams = z.object({ id, studentId: id });

/* ---------- Result settings ---------- */

export const resultSettingsBody = z
  .object({
    gradeScale: z
      .array(
        z.object({
          grade: z.string().trim().min(1).max(4),
          minPercent: z.number().min(0).max(100),
          remark: z.string().trim().max(40).default(''),
        }),
      )
      .min(2)
      .max(12)
      .refine((list) => new Set(list.map((b) => b.grade)).size === list.length, {
        message: 'Each grade can appear only once.',
      })
      .refine((list) => list.some((b) => b.minPercent === 0), {
        message: 'One grade must start at 0 (the fail grade).',
      }),
    defaultPassPercent: z.number().min(1).max(100),
    positionsForPassedOnly: z.boolean(),
    characterOptions: z.array(z.string().trim().min(1).max(40)).min(1).max(12),
    indicators: z.array(z.string().trim().min(1).max(40)).max(15),
    card: z.object({
      layout: z.enum(['DETAILED', 'STANDARD']),
      showPosition: z.boolean(),
      showCharacter: z.boolean(),
      showRemarks: z.boolean(),
      showAttendance: z.boolean(),
      footerNote: z.string().trim().max(200),
      signerTitle: z.string().trim().max(60),
    }),
    whatsapp: z.object({
      passTemplate: z.string().trim().min(5).max(600),
      failTemplate: z.string().trim().min(5).max(600),
    }),
  })
  .partial();
export type ResultSettingsInput = z.infer<typeof resultSettingsBody>;

/* ---------- Subjects ---------- */

export const createSubjectBody = z.object({
  name: z.string().trim().min(1).max(60),
  nameUrdu: z.string().trim().max(60).default(''),
  code: z.string().trim().max(12).default(''),
  order: z.int().min(0).max(999).optional(),
});
export type CreateSubjectInput = z.infer<typeof createSubjectBody>;

export const updateSubjectBody = z
  .object({
    name: z.string().trim().min(1).max(60),
    nameUrdu: z.string().trim().max(60),
    code: z.string().trim().max(12),
    order: z.int().min(0).max(999),
    active: z.boolean(),
  })
  .partial();
export type UpdateSubjectInput = z.infer<typeof updateSubjectBody>;

/* ---------- Class subjects ---------- */

export const classSubjectsQuery = z.object({ sessionId: id, classId: id.optional() });
export type ClassSubjectsQuery = z.infer<typeof classSubjectsQuery>;

export const classSubjectsParams = z.object({ sessionId: id, classId: id });

export const putClassSubjectsBody = z
  .array(
    z
      .object({
        subjectId: id,
        totalMarks: z.int().min(1).max(1000),
        /** Left out: the default pass percent of the total, rounded up. */
        passMarks: z.int().min(0).max(1000).optional(),
        countInTotal: z.boolean().default(true),
        order: z.int().min(0).max(999).optional(),
      })
      .refine((s) => s.passMarks === undefined || s.passMarks <= s.totalMarks, {
        message: 'Pass marks cannot be more than the total marks.',
        path: ['passMarks'],
      }),
  )
  .max(30)
  .refine((list) => new Set(list.map((s) => s.subjectId)).size === list.length, {
    message: 'A subject can be added to a class only once.',
  });
export type PutClassSubjectsInput = z.infer<typeof putClassSubjectsBody>;

export const copyClassSubjectsBody = z.object({
  sessionId: id,
  fromClassId: id,
  toClassIds: z.array(id).min(1).max(30),
});
export type CopyClassSubjectsInput = z.infer<typeof copyClassSubjectsBody>;

/* ---------- Exams ---------- */

export const examsQuery = z.object({ sessionId: id.optional() });

const examFields = {
  sessionId: id,
  name: z.string().trim().min(2).max(80),
  type: z.enum(EXAM_TYPES),
  classIds: z.array(id).min(1).max(30),
  startDate: ymd,
  endDate: ymd,
};

export const createExamBody = z.object(examFields).refine((e) => e.startDate <= e.endDate, {
  message: 'The end date cannot be before the start date.',
  path: ['endDate'],
});
export type CreateExamInput = z.infer<typeof createExamBody>;

export const updateExamBody = z.object(examFields).partial();
export type UpdateExamInput = z.infer<typeof updateExamBody>;

export const reasonBody = z.object({ reason: z.string().trim().min(3).max(250) });

/* ---------- Marks and notes ---------- */

export const markItem = z.object({
  /** Made on the phone; the server keeps its own id when the mark already exists. */
  _id: id.optional(),
  studentId: id,
  subjectId: id,
  status: z.enum(MARK_STATUSES),
  obtained: z.number().nullable().default(null),
  /** The version the phone last pulled; left out for a mark the phone has never seen. */
  version: z.int().min(1).optional(),
});
export type MarkItem = z.infer<typeof markItem>;

export const putMarksBody = z.array(markItem).min(1).max(500);

/** SAVE_MARK sync operation: one mark entered offline. */
export const saveMarkPayload = markItem.extend({ examId: id });

export const noteItem = z.object({
  _id: id.optional(),
  studentId: id,
  character: z.string().trim().max(40).default(''),
  regularity: z.string().trim().max(40).default(''),
  remarks: z.string().trim().max(100).default(''),
  indicators: z
    .record(z.string().max(40), z.enum(['GOOD', 'SATISFACTORY', 'NEEDS_IMPROVEMENT']))
    .default({}),
  version: z.int().min(1).optional(),
});
export type NoteItem = z.infer<typeof noteItem>;

export const putNotesBody = z.array(noteItem).min(1).max(500);
export const saveNotePayload = noteItem.extend({ examId: id });

export const marksQuery = z.object({ sectionId: id.optional(), subjectId: id.optional() });
export type MarksQuery = z.infer<typeof marksQuery>;

/* ---------- Results and reports ---------- */

export const resultsQuery = z.object({ classId: id.optional(), sectionId: id.optional() });
export type ResultsQuery = z.infer<typeof resultsQuery>;

export const reportParams = z.object({ id, type: z.enum(REPORT_TYPES) });
export const reportQuery = z.object({
  classId: id,
  sectionId: id.optional(),
  subjectId: id.optional(),
  sortBy: z.enum(['roll', 'position']).optional(),
});
export type ReportQuery = z.infer<typeof reportQuery>;

export const correctMarkBody = z.object({
  subjectId: id,
  status: z.enum(MARK_STATUSES),
  obtained: z.number().nullable().default(null),
  reason: z.string().trim().min(3).max(250),
});
export type CorrectMarkInput = z.infer<typeof correctMarkBody>;
