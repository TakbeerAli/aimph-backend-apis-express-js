import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import { newId } from '../../common/utils/ids.js';
import { syncPlugin, type SyncFields } from '../../db/syncPlugin.js';
import type {
  GradeBand,
  MarkStatus,
  ResultVerdict,
  SubjectConfig,
  SubjectResult,
} from './results.engine.js';

/*
 * Result module (exams, marks and results). Every collection syncs to the phones like the
 * others (syncPlugin: version + syncSeq). Teachers' phones get only their sections' marks,
 * notes and results; subjects, class subjects and exams go to everyone.
 */

export const EXAM_TYPES = ['MONTHLY', 'TERM', 'MID', 'ANNUAL', 'OTHER'] as const;
export const EXAM_STATUSES = ['DRAFT', 'MARKS_OPEN', 'LOCKED', 'PUBLISHED'] as const;
export const MARK_STATUSES = ['ENTERED', 'ABSENT', 'EXEMPT'] as const;
export type ExamType = (typeof EXAM_TYPES)[number];
export type ExamStatus = (typeof EXAM_STATUSES)[number];

/* ---------- subjects ---------- */

export interface SubjectAttrs extends SyncFields {
  _id: string;
  name: string;
  nameUrdu: string;
  code: string;
  order: number;
  active: boolean;
  /** Deleted by the Super Admin; kept so phones learn about it. */
  isDeleted?: boolean;
}

const subjectSchema = new Schema<SubjectAttrs>(
  {
    _id: { type: String, default: newId },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    nameUrdu: { type: String, trim: true, maxlength: 60, default: '' },
    code: { type: String, trim: true, maxlength: 12, default: '' },
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    isDeleted: { type: Boolean },
  },
  { collection: 'subjects', timestamps: true, versionKey: false },
);
subjectSchema.plugin(syncPlugin);
// "maths" and "Maths" are the same subject.
subjectSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export const Subject = mongoose.model<SubjectAttrs>('Subject', subjectSchema);
export type SubjectDoc = HydratedDocument<SubjectAttrs>;

/* ---------- class subjects (the subjects of one class in one session) ---------- */

export interface ClassSubjectAttrs extends SyncFields {
  _id: string;
  sessionId: string;
  classId: string;
  subjectId: string;
  totalMarks: number;
  passMarks: number;
  countInTotal: boolean;
  order: number;
  /** Removed from the class; kept so phones learn about it. */
  isDeleted: boolean;
}

const classSubjectSchema = new Schema<ClassSubjectAttrs>(
  {
    _id: { type: String, default: newId },
    sessionId: { type: String, required: true },
    classId: { type: String, required: true },
    subjectId: { type: String, required: true },
    totalMarks: { type: Number, required: true, min: 1, max: 1000 },
    passMarks: { type: Number, required: true, min: 0, max: 1000 },
    countInTotal: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
    isDeleted: { type: Boolean, default: false },
  },
  { collection: 'class_subjects', timestamps: true, versionKey: false },
);
classSubjectSchema.plugin(syncPlugin);
classSubjectSchema.index({ sessionId: 1, classId: 1, subjectId: 1 }, { unique: true });

export const ClassSubject = mongoose.model<ClassSubjectAttrs>('ClassSubject', classSubjectSchema);
export type ClassSubjectDoc = HydratedDocument<ClassSubjectAttrs>;

/* ---------- exams ---------- */

export interface HeaderSnapshot {
  schoolName: string;
  logoUrl: string;
  principalName: string;
  designation: string;
  signatureUrl: string | null;
}

export interface ExamAttrs extends SyncFields {
  _id: string;
  sessionId: string;
  name: string;
  type: ExamType;
  classIds: string[];
  startDate: Date;
  endDate: Date;
  status: ExamStatus;
  /** Written when the exam is opened; later changes to class subjects never touch it. */
  subjectsSnapshot: { classId: string; subjects: SubjectConfig[] }[];
  gradeScaleSnapshot: GradeBand[];
  ruleSnapshot: { positionsForPassedOnly: boolean };
  /** Written at publish (School Profile and Certificate Settings). */
  headerSnapshot: HeaderSnapshot | null;
  openedAt: Date | null;
  lockedAt: Date | null;
  publishedAt: Date | null;
  publishedBy: string | null;
  /** Deleted (after the draft stage only by the Super Admin); kept so phones learn about it. */
  isDeleted: boolean;
}

const subjectConfigSchema = new Schema(
  {
    subjectId: { type: String, required: true },
    name: { type: String, required: true },
    nameUrdu: { type: String, default: null },
    totalMarks: { type: Number, required: true },
    passMarks: { type: Number, required: true },
    countInTotal: { type: Boolean, required: true },
    order: { type: Number, required: true },
  },
  { _id: false },
);

const gradeBandSchema = new Schema(
  {
    grade: { type: String, required: true },
    minPercent: { type: Number, required: true },
    remark: { type: String, default: '' },
  },
  { _id: false },
);

const examSchema = new Schema<ExamAttrs>(
  {
    _id: { type: String, default: newId },
    sessionId: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    type: { type: String, enum: EXAM_TYPES, required: true },
    classIds: { type: [String], default: [] },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: { type: String, enum: EXAM_STATUSES, default: 'DRAFT' },
    subjectsSnapshot: {
      type: [
        new Schema(
          { classId: { type: String, required: true }, subjects: [subjectConfigSchema] },
          { _id: false },
        ),
      ],
      default: [],
    },
    gradeScaleSnapshot: { type: [gradeBandSchema], default: [] },
    ruleSnapshot: {
      positionsForPassedOnly: { type: Boolean, default: true },
    },
    headerSnapshot: {
      type: new Schema(
        {
          schoolName: String,
          logoUrl: String,
          principalName: String,
          designation: String,
          signatureUrl: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    openedAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },
    publishedBy: { type: String, default: null },
    isDeleted: { type: Boolean, default: false },
  },
  { collection: 'exams', timestamps: true, versionKey: false },
);
examSchema.plugin(syncPlugin);
examSchema.index({ sessionId: 1, startDate: -1 });

export const Exam = mongoose.model<ExamAttrs>('Exam', examSchema);
export type ExamDoc = HydratedDocument<ExamAttrs>;

/* ---------- marks ---------- */

export interface MarkAttrs extends SyncFields {
  _id: string;
  examId: string;
  studentId: string;
  /** Copied from the student when first entered, so later section changes do not move it. */
  classId: string;
  sectionId: string;
  rollNo: number | null;
  subjectId: string;
  status: MarkStatus;
  obtained: number | null;
  enteredBy: string;
  enteredAt: Date;
}

const markSchema = new Schema<MarkAttrs>(
  {
    _id: { type: String, default: newId },
    examId: { type: String, required: true },
    studentId: { type: String, required: true },
    classId: { type: String, required: true },
    sectionId: { type: String, required: true },
    rollNo: { type: Number, default: null },
    subjectId: { type: String, required: true },
    status: { type: String, enum: MARK_STATUSES, required: true },
    obtained: { type: Number, default: null },
    enteredBy: { type: String, required: true },
    enteredAt: { type: Date, required: true },
  },
  { collection: 'marks', timestamps: true, versionKey: false },
);
markSchema.plugin(syncPlugin);
markSchema.index({ examId: 1, studentId: 1, subjectId: 1 }, { unique: true });
markSchema.index({ examId: 1, sectionId: 1 });

export const Mark = mongoose.model<MarkAttrs>('Mark', markSchema);
export type MarkDoc = HydratedDocument<MarkAttrs>;

/* ---------- character, remarks and indicators of a student in an exam ---------- */

export interface ExamStudentNoteAttrs extends SyncFields {
  _id: string;
  examId: string;
  studentId: string;
  classId: string;
  sectionId: string;
  character: string;
  regularity: string;
  remarks: string;
  /** Indicator name -> GOOD, SATISFACTORY or NEEDS_IMPROVEMENT (the detailed marks certificate). */
  indicators: Record<string, string>;
}

const noteSchema = new Schema<ExamStudentNoteAttrs>(
  {
    _id: { type: String, default: newId },
    examId: { type: String, required: true },
    studentId: { type: String, required: true },
    classId: { type: String, required: true },
    sectionId: { type: String, required: true },
    character: { type: String, trim: true, maxlength: 40, default: '' },
    regularity: { type: String, trim: true, maxlength: 40, default: '' },
    remarks: { type: String, trim: true, maxlength: 100, default: '' },
    indicators: { type: Schema.Types.Mixed, default: {} },
  },
  { collection: 'exam_student_notes', timestamps: true, versionKey: false, minimize: false },
);
noteSchema.plugin(syncPlugin);
noteSchema.index({ examId: 1, studentId: 1 }, { unique: true });
noteSchema.index({ examId: 1, sectionId: 1 });

export const ExamStudentNote = mongoose.model<ExamStudentNoteAttrs>('ExamStudentNote', noteSchema);
export type ExamStudentNoteDoc = HydratedDocument<ExamStudentNoteAttrs>;

/* ---------- the frozen result (written at publish) ---------- */

export interface ExamResultAttrs extends SyncFields {
  _id: string;
  examId: string;
  studentId: string;
  studentName: string;
  fatherName: string;
  admissionNo: number;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  rollNo: number | null;
  subjects: SubjectResult[];
  totalMarks: number;
  obtainedMarks: number;
  percentage: number;
  grade: string;
  remark: string;
  result: ResultVerdict;
  failedSubjectIds: string[];
  absentSubjectIds: string[];
  classPosition: number | null;
  sectionPosition: number | null;
  character: string;
  regularity: string;
  remarks: string;
  indicators: Record<string, string>;
  attendancePercent: number | null;
  /** The section's teacher at publish time (printed under the signature line). */
  classTeacherName: string;
  /** 1 at publish, +1 for each correction of this student's marks. */
  revision: number;
  revisedAt: Date | null;
}

const subjectResultSchema = new Schema(
  {
    subjectId: String,
    name: String,
    nameUrdu: { type: String, default: null },
    totalMarks: Number,
    passMarks: Number,
    countInTotal: Boolean,
    status: { type: String, default: null },
    obtained: { type: Number, default: null },
    percentage: { type: Number, default: null },
    grade: String,
    failed: Boolean,
  },
  { _id: false },
);

const examResultSchema = new Schema<ExamResultAttrs>(
  {
    _id: { type: String, default: newId },
    examId: { type: String, required: true },
    studentId: { type: String, required: true },
    studentName: { type: String, required: true },
    fatherName: { type: String, default: '' },
    admissionNo: { type: Number, required: true },
    classId: { type: String, required: true },
    className: { type: String, required: true },
    sectionId: { type: String, required: true },
    sectionName: { type: String, required: true },
    rollNo: { type: Number, default: null },
    subjects: { type: [subjectResultSchema], default: [] },
    totalMarks: Number,
    obtainedMarks: Number,
    percentage: Number,
    grade: String,
    remark: { type: String, default: '' },
    result: { type: String, enum: ['PASS', 'FAIL', 'ABSENT'], required: true },
    failedSubjectIds: { type: [String], default: [] },
    absentSubjectIds: { type: [String], default: [] },
    classPosition: { type: Number, default: null },
    sectionPosition: { type: Number, default: null },
    character: { type: String, default: '' },
    regularity: { type: String, default: '' },
    remarks: { type: String, default: '' },
    indicators: { type: Schema.Types.Mixed, default: {} },
    attendancePercent: { type: Number, default: null },
    classTeacherName: { type: String, default: '' },
    revision: { type: Number, default: 1 },
    revisedAt: { type: Date, default: null },
  },
  { collection: 'exam_results', timestamps: true, versionKey: false, minimize: false },
);
examResultSchema.plugin(syncPlugin);
examResultSchema.index({ examId: 1, studentId: 1 }, { unique: true });
examResultSchema.index({ examId: 1, sectionId: 1 });

export const ExamResult = mongoose.model<ExamResultAttrs>('ExamResult', examResultSchema);
export type ExamResultDoc = HydratedDocument<ExamResultAttrs>;
