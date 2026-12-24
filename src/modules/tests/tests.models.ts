import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import { newId } from '../../common/utils/ids.js';
import { syncPlugin, type SyncFields } from '../../db/syncPlugin.js';
import type { TestMarkStatus, TestStatus, TestType } from './tests.engine.js';

/*
 * Tests module (daily, weekly and monthly tests). Both collections sync to the phones: the Admin
 * gets everything, a teacher only the tests they created and those tests' marks.
 */

export const TEST_TYPE_VALUES = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;
export const TEST_STATUS_VALUES = ['IN_PROGRESS', 'SUBMITTED'] as const;
export const TEST_MARK_STATUS_VALUES = ['PRESENT', 'ABSENT'] as const;

export interface TestAttrs extends SyncFields {
  _id: string;
  sessionId: string;
  type: TestType;
  classId: string;
  className: string;
  /** null: the whole class. */
  sectionId: string | null;
  sectionName: string;
  subjectName: string;
  /** Lower case, single spaces: "Urdu" and " urdu" are one subject. */
  subjectKey: string;
  topic: string;
  testDate: Date;
  totalMarks: number;
  status: TestStatus;
  teacherId: string;
  teacherName: string;
  submittedAt: Date | null;
  /** Soft delete; kept so phones learn about it. */
  isDeleted: boolean;
  deletedBy: string | null;
}

const testSchema = new Schema<TestAttrs>(
  {
    _id: { type: String, default: newId },
    sessionId: { type: String, required: true },
    type: { type: String, enum: TEST_TYPE_VALUES, required: true },
    classId: { type: String, required: true },
    className: { type: String, required: true },
    sectionId: { type: String, default: null },
    sectionName: { type: String, default: '' },
    subjectName: { type: String, required: true, trim: true, maxlength: 40 },
    subjectKey: { type: String, required: true },
    topic: { type: String, trim: true, maxlength: 60, default: '' },
    testDate: { type: Date, required: true },
    totalMarks: { type: Number, required: true, min: 1, max: 500 },
    status: { type: String, enum: TEST_STATUS_VALUES, default: 'IN_PROGRESS' },
    teacherId: { type: String, required: true },
    teacherName: { type: String, default: '' },
    submittedAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedBy: { type: String, default: null },
  },
  { collection: 'tests', timestamps: true, versionKey: false },
);
testSchema.plugin(syncPlugin);
testSchema.index({ sessionId: 1, testDate: 1 });
testSchema.index({ sessionId: 1, classId: 1, testDate: 1 });
testSchema.index({ teacherId: 1, testDate: 1 });

export const Test = mongoose.model<TestAttrs>('Test', testSchema);
export type TestDoc = HydratedDocument<TestAttrs>;

export interface TestMarkAttrs extends SyncFields {
  _id: string;
  testId: string;
  /** Copied from the test: a teacher's phone pulls the marks of their own tests. */
  teacherId: string;
  studentId: string;
  /** Copied when first saved, so old tests stay right after a promotion or section change. */
  studentName: string;
  rollNo: number | null;
  sectionId: string;
  sectionName: string;
  status: TestMarkStatus;
  /** null when absent. */
  obtained: number | null;
  /** The box was emptied again: "not entered yet". */
  isDeleted: boolean;
}

const testMarkSchema = new Schema<TestMarkAttrs>(
  {
    _id: { type: String, default: newId },
    testId: { type: String, required: true },
    teacherId: { type: String, required: true },
    studentId: { type: String, required: true },
    studentName: { type: String, required: true },
    rollNo: { type: Number, default: null },
    sectionId: { type: String, required: true },
    sectionName: { type: String, default: '' },
    status: { type: String, enum: TEST_MARK_STATUS_VALUES, required: true },
    obtained: { type: Number, default: null },
    isDeleted: { type: Boolean, default: false },
  },
  { collection: 'test_marks', timestamps: true, versionKey: false },
);
testMarkSchema.plugin(syncPlugin);
testMarkSchema.index({ testId: 1, studentId: 1 }, { unique: true });
testMarkSchema.index({ teacherId: 1 });
testMarkSchema.index({ studentId: 1 });

export const TestMark = mongoose.model<TestMarkAttrs>('TestMark', testMarkSchema);
export type TestMarkDoc = HydratedDocument<TestMarkAttrs>;
