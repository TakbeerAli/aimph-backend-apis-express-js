import mongoose, { type mongo } from 'mongoose';
import {
  hasFeature,
  hasPermission,
  inScope,
  seesStudents,
  type AdminFeature,
} from '../../common/permissions.js';
import { z } from 'zod';
import { AppError, type ErrorCode } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { saveSheetBody } from '../attendance/attendance.schemas.js';
import { saveSheet } from '../attendance/attendance.service.js';
import { createPaymentBody } from '../payments/payments.schemas.js';
import { createPayment } from '../payments/payments.service.js';
import { admitStudentBody, updateStudentBody } from '../students/students.schemas.js';
import { admitStudent, updateStudent } from '../students/students.service.js';
import { User } from '../users/users.model.js';
import { saveMarkPayload, saveNotePayload } from '../results/results.schemas.js';
import { saveMarkFromSync, saveNoteFromSync } from '../results/results.service.js';
import {
  deleteTestPayload,
  saveTestMarkPayload,
  saveTestPayload,
  submitTestPayload,
} from '../tests/tests.schemas.js';
import * as tests from '../tests/tests.service.js';
import {
  SYNC_OPERATION_TYPES,
  updateStudentPayload,
  type PullQuery,
  type SyncOperation,
  type SyncOperationType,
} from './sync.schemas.js';

/* ---------- Push: phone → server (Section 9.1) ---------- */

export type SyncResultStatus = 'APPLIED' | 'DUPLICATE' | 'REJECTED' | 'NEEDS_REVIEW';

export interface SyncResult {
  opId: string;
  status: SyncResultStatus;
  errorCode?: ErrorCode;
  message?: string;
  record?: unknown;
}

/**
 * Student operations come from the Admin phone, or a teacher with the admission permission.
 * Payments come from any phone.
 */
const ADMISSION_ONLY: SyncOperationType[] = ['CREATE_STUDENT', 'UPDATE_STUDENT'];

/** What a limited Admin needs for the other operations (teachers are checked in the services). */
const ADMIN_OPERATION: Partial<Record<SyncOperationType, AdminFeature>> = {
  CREATE_PAYMENT: 'FEES',
  SAVE_ATTENDANCE: 'ATTENDANCE',
  SAVE_MARK: 'RESULTS',
  SAVE_EXAM_NOTE: 'RESULTS',
  SAVE_TEST: 'TESTS',
  SAVE_TEST_MARK: 'TESTS',
  SUBMIT_TEST: 'TESTS',
  DELETE_TEST: 'TESTS',
};

const isOperationType = (type: string): type is SyncOperationType =>
  (SYNC_OPERATION_TYPES as readonly string[]).includes(type);

/** One operation. Each service call runs in its own transaction. */
async function applyOperation(user: AuthUser, op: SyncOperation): Promise<SyncResult> {
  if (!isOperationType(op.type)) {
    throw new AppError('VALIDATION_ERROR', `Unknown operation type ${op.type}.`);
  }
  if (ADMISSION_ONLY.includes(op.type) && !hasPermission(user, 'ADMISSION')) {
    throw new AppError('FORBIDDEN', 'Only the Admin can change students.');
  }

  const needed = ADMIN_OPERATION[op.type];
  if (user.role === 'ADMIN' && needed && !hasFeature(user, needed)) {
    throw new AppError('FORBIDDEN', 'You do not have permission to do this.');
  }

  switch (op.type) {
    case 'CREATE_PAYMENT': {
      // Offline money is already collected: capping + NEEDS_REVIEW instead of an error.
      const result = await createPayment(user, createPaymentBody.parse(op.payload), 'SYNC');
      const status: SyncResultStatus = result.duplicate
        ? 'DUPLICATE'
        : result.payment.status === 'NEEDS_REVIEW'
          ? 'NEEDS_REVIEW'
          : 'APPLIED';
      return { opId: op.opId, status, record: result.payment.toJSON() };
    }
    case 'CREATE_STUDENT': {
      const input = admitStudentBody.parse(op.payload);
      if (!input._id) {
        throw new AppError(
          'VALIDATION_ERROR',
          'An offline admission must include the student _id.',
        );
      }
      const result = await admitStudent(user, input);
      return {
        opId: op.opId,
        status: result.duplicate ? 'DUPLICATE' : 'APPLIED',
        record: result.student.toJSON(),
      };
    }
    case 'SAVE_ATTENDANCE': {
      // Marked offline today; the same sheet id sent again is DUPLICATE.
      const { sheet, status } = await saveSheet(user, saveSheetBody.parse(op.payload));
      return {
        opId: op.opId,
        status:
          status === 'DUPLICATE'
            ? 'DUPLICATE'
            : status === 'NEEDS_REVIEW'
              ? 'NEEDS_REVIEW'
              : 'APPLIED',
        record: sheet.toJSON(),
      };
    }
    case 'SAVE_MARK': {
      // One mark entered offline. Idempotent by (exam, student, subject).
      const { examId, ...item } = saveMarkPayload.parse(op.payload);
      const { mark, duplicate } = await saveMarkFromSync(user, examId, item);
      return { opId: op.opId, status: duplicate ? 'DUPLICATE' : 'APPLIED', record: mark.toJSON() };
    }
    case 'SAVE_EXAM_NOTE': {
      const { examId, ...item } = saveNotePayload.parse(op.payload);
      const note = await saveNoteFromSync(user, examId, item);
      return { opId: op.opId, status: 'APPLIED', record: note.toJSON() };
    }
    case 'SAVE_TEST': {
      // Created or changed offline. The same test sent again is DUPLICATE.
      const { test, duplicate } = await tests.saveTestFromSync(
        user,
        saveTestPayload.parse(op.payload),
      );
      return { opId: op.opId, status: duplicate ? 'DUPLICATE' : 'APPLIED', record: test.toJSON() };
    }
    case 'SAVE_TEST_MARK': {
      const { testId, ...item } = saveTestMarkPayload.parse(op.payload);
      const mark = await tests.saveMarkFromSync(user, testId, item);
      return { opId: op.opId, status: 'APPLIED', ...(mark && { record: mark.toJSON() }) };
    }
    case 'SUBMIT_TEST': {
      const { testId, markAbsent } = submitTestPayload.parse(op.payload);
      const { test, duplicate } = await tests.submitTest(user, testId, markAbsent);
      return { opId: op.opId, status: duplicate ? 'DUPLICATE' : 'APPLIED', record: test.toJSON() };
    }
    case 'DELETE_TEST': {
      const { testId } = deleteTestPayload.parse(op.payload);
      const test = await tests.deleteTest(user, testId);
      return { opId: op.opId, status: 'APPLIED', record: test.toJSON() };
    }
    case 'UPDATE_STUDENT': {
      // A stale version is rejected with the server copy; the Admin re-applies the edit.
      const { id, version, changes } = updateStudentPayload.parse(op.payload);
      const input = updateStudentBody.parse({ ...changes, version });
      const student = await updateStudent(user, id, input);
      return { opId: op.opId, status: 'APPLIED', record: student.toJSON() };
    }
  }
}

function rejection(opId: string, err: unknown): SyncResult {
  if (err instanceof AppError) {
    return {
      opId,
      status: 'REJECTED',
      errorCode: err.code,
      message: err.message,
      // VERSION_CONFLICT carries the current server copy.
      ...(err.details?.current !== undefined && { record: err.details.current }),
    };
  }
  if (err instanceof z.ZodError) {
    const message = err.issues
      .map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`)
      .join('; ');
    return { opId, status: 'REJECTED', errorCode: 'VALIDATION_ERROR', message };
  }
  logger.error({ err, opId }, 'Sync operation failed');
  return {
    opId,
    status: 'REJECTED',
    errorCode: 'INTERNAL_ERROR',
    message: 'Something went wrong.',
  };
}

/** Records when the user last synced. Written directly so it does not count as a change to pull. */
async function touchLastSync(user: AuthUser): Promise<void> {
  await mongoose.connection
    .collection<{ _id: string }>('users')
    .updateOne({ _id: user.id }, { $set: { lastSyncAt: new Date() } });
}

/**
 * Applies operations in order. One failing operation never blocks the others. The phone
 * removes APPLIED, DUPLICATE and NEEDS_REVIEW operations from its outbox and shows REJECTED ones.
 */
export async function push(user: AuthUser, operations: SyncOperation[]): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  for (const op of operations) {
    try {
      results.push(await applyOperation(user, op));
    } catch (err) {
      results.push(rejection(op.opId, err));
    }
  }
  await touchLastSync(user);
  return results;
}

/* ---------- Pull: server → phone (Section 9.2) ---------- */

const PULLED = [
  'academic_sessions',
  'classes',
  'students',
  'fee_structures',
  'vouchers',
  'payments',
  'settings',
  'users',
  'certificates',
  'calendar_events',
  'attendance_sheets',
  'subjects',
  'class_subjects',
  'exams',
  'marks',
  'exam_student_notes',
  'exam_results',
  'tests',
  'test_marks',
  'test_roster',
  'deleted_records',
] as const;
type PulledCollection = (typeof PULLED)[number];

interface PulledDoc {
  _id: string;
  syncSeq: number;
  [key: string]: unknown;
}

export interface PullResult {
  changes: Record<PulledCollection, PulledDoc[]>;
  nextSince: number;
  hasMore: boolean;
  /**
   * Teacher: sections taken away since `since`. The phone deletes their local students,
   * vouchers, payments (and attendance sheets).
   */
  revokedSectionIds: string[];
  /**
   * Teacher: a section was added since `since`; its older records were never sent to this
   * phone, so it must pull again from 0.
   */
  resetRequired: boolean;
}

/**
 * Each collection and what this user may receive from it. Pull reads raw documents, so
 * anything secret must be excluded here explicitly.
 */
interface Source {
  name: PulledCollection;
  /** The MongoDB collection, when it is not `name` (test_roster reads students). */
  collection?: string;
  filter: mongo.Filter<PulledDoc>;
  projection?: Record<string, 0 | 1>;
}

/** Collections a limited Admin's phone gets only with one of these features. */
const ADMIN_COLLECTION: Partial<Record<PulledCollection, AdminFeature[]>> = {
  fee_structures: ['FEES', 'STUDENTS', 'SETTINGS'],
  vouchers: ['FEES'],
  payments: ['FEES'],
  attendance_sheets: ['ATTENDANCE'],
  subjects: ['RESULTS'],
  class_subjects: ['RESULTS'],
  exams: ['RESULTS'],
  marks: ['RESULTS'],
  exam_student_notes: ['RESULTS'],
  exam_results: ['RESULTS'],
  tests: ['TESTS'],
  test_marks: ['TESTS'],
};

/** Teachers test any class: every student, with only the fields a test needs. */
const ROSTER_FIELDS = {
  fullName: 1,
  'guardian.fatherName': 1,
  'current.classId': 1,
  'current.sectionId': 1,
  'current.rollNo': 1,
  status: 1,
  admissionDate: 1,
  version: 1,
  syncSeq: 1,
} as const;

function sources(user: AuthUser): Source[] {
  // A teacher's own sections plus the classes the Admin gave them (all, for some permissions).
  const teacher = user.role === 'TEACHER' && !user.studentScope.all;
  const mine = { $in: user.studentScope.sectionIds };
  const all: Source[] = [
    { name: 'academic_sessions', filter: {} },
    { name: 'classes', filter: {} },
    // A teacher's phone gets only their sections' students, vouchers and payments.
    {
      name: 'students',
      filter: teacher
        ? {
            $or: [
              { 'current.sectionId': mine },
              // Moved to another section: sent once more so the phone sees it has left.
              { 'classHistory.sectionChanges.fromSectionId': mine },
            ],
          }
        : {},
    },
    { name: 'fee_structures', filter: {} },
    { name: 'vouchers', filter: teacher ? { sectionId: mine } : {} },
    {
      name: 'payments',
      // Teacher: their own receipts plus payments for students in their sections.
      filter: teacher ? { $or: [{ receivedBy: user.id }, { sectionIdAtPayment: mine }] } : {},
    },
    // Counters are internal and never leave the server.
    { name: 'settings', filter: {}, projection: { counters: 0 } },
    // Only the user's own record, never the password or refresh-token hashes.
    {
      name: 'users',
      filter: { _id: user.id },
      projection: {
        passwordHash: 0,
        refreshTokenHash: 0,
        sessionHashes: 0,
        portalPassword: 0,
        sectionsAddedSeq: 0,
        revokedSections: 0,
      },
    },
    // Certificates live only on the Admin phone; teachers' phones never receive them.
    { name: 'certificates', filter: {} },
    // Holidays and make-up days, including deleted ones (isDeleted) so phones remove them.
    { name: 'calendar_events', filter: {} },
    // Teacher: only their own sections' sheets.
    { name: 'attendance_sheets', filter: teacher ? { sectionId: mine } : {} },
    // Results: exam set-up goes to everyone; marks, notes and results only for the
    // teacher's own (assigned) sections.
    { name: 'subjects', filter: {} },
    { name: 'class_subjects', filter: {} },
    { name: 'exams', filter: {} },
    ...(['marks', 'exam_student_notes', 'exam_results'] as const).map((name) => ({
      name,
      filter: user.role === 'TEACHER' ? { sectionId: { $in: user.assignedSectionIds } } : {},
    })),
    // Tests: the Admin gets all, a teacher only their own tests and those tests' marks.
    { name: 'tests', filter: user.role === 'TEACHER' ? { teacherId: user.id } : {} },
    { name: 'test_marks', filter: user.role === 'TEACHER' ? { teacherId: user.id } : {} },
    // Records the Super Admin removed: only which ones, never the kept copy.
    { name: 'deleted_records', filter: {}, projection: { entity: 1, recordId: 1, syncSeq: 1 } },
    // Teacher only: the roster of every class (old register students who left are not needed).
    ...(user.role === 'TEACHER'
      ? [
          {
            name: 'test_roster' as const,
            collection: 'students',
            filter: { $or: [{ status: 'ACTIVE' }, { fromRegister: { $ne: true } }] },
            projection: ROSTER_FIELDS,
          },
        ]
      : []),
  ];
  return all.filter(({ name }) => {
    if (name === 'certificates') return hasPermission(user, 'CERTIFICATES');
    if (user.role !== 'ADMIN') return true;
    const needs = ADMIN_COLLECTION[name];
    if (name === 'students') return seesStudents(user.features);
    return !needs || needs.some((f) => hasFeature(user, f));
  });
}

/**
 * Teacher: sections removed or added since the phone's last pull. Admin: whether their
 * features changed (the phone then starts again from 0).
 */
async function sectionChanges(
  user: AuthUser,
  since: number,
): Promise<Pick<PullResult, 'revokedSectionIds' | 'resetRequired'>> {
  if (since === 0) {
    return { revokedSectionIds: [], resetRequired: false };
  }
  const record = await User.findById(user.id, { sectionsAddedSeq: 1, revokedSections: 1 }).lean();
  const revoked = (user.role === 'TEACHER' ? (record?.revokedSections ?? []) : [])
    .filter((r) => r.seq > since && !inScope(user.studentScope, r.sectionId))
    .map((r) => r.sectionId);
  return {
    revokedSectionIds: [...new Set(revoked)],
    resetRequired: (record?.sectionsAddedSeq ?? 0) > since,
  };
}

/**
 * Every document with syncSeq > since, oldest change first, at most `limit` in total.
 * syncSeq values are unique across collections, so the page can be cut cleanly anywhere and
 * the next call continues from `nextSince` without missing or repeating anything.
 */
export async function pull(user: AuthUser, query: PullQuery): Promise<PullResult> {
  const batches = await Promise.all(
    sources(user).map(async ({ name, collection, filter, projection }) => {
      const docs = await mongoose.connection
        .collection<PulledDoc>(collection ?? name)
        .find({ ...filter, syncSeq: { $gt: query.since } }, { projection: projection ?? {} })
        .sort({ syncSeq: 1 })
        .limit(query.limit + 1)
        .toArray();
      return docs.map((doc) => ({ name, doc }));
    }),
  );

  const merged = batches.flat().sort((a, b) => a.doc.syncSeq - b.doc.syncSeq);
  // test_roster shares syncSeq values with students: never cut between the two copies.
  let size = Math.min(query.limit, merged.length);
  while (size < merged.length && merged[size]!.doc.syncSeq === merged[size - 1]!.doc.syncSeq) {
    size += 1;
  }
  const page = merged.slice(0, size);

  const changes = Object.fromEntries(PULLED.map((name) => [name, [] as PulledDoc[]])) as Record<
    PulledCollection,
    PulledDoc[]
  >;
  for (const { name, doc } of page) changes[name].push(doc);

  await touchLastSync(user);
  return {
    changes,
    nextSince: page.at(-1)?.doc.syncSeq ?? query.since,
    hasMore: merged.length > page.length,
    ...(await sectionChanges(user, query.since)),
  };
}
