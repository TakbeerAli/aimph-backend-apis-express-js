import type { ClientSession } from 'mongoose';
import { diffFields, writeAudit } from '../../common/audit.js';
import { AppError, type ErrorCode } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { dateOnly, toYmd } from '../../common/utils/dates.js';
import { insertManySynced } from '../../db/syncPlugin.js';
import { withTransaction } from '../../db/transaction.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { sectionOnDate } from '../attendance/attendance.rules.js';
import { enrolledStudents, historyOf } from '../attendance/attendance.service.js';
import { SchoolClass, type ClassAttrs } from '../classes/classes.model.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { resultPublished } from '../notifications/events.js';
import { getSettings } from '../settings/settings.service.js';
import { Student } from '../students/students.model.js';
import { User } from '../users/users.model.js';
import {
  buildReport,
  checkMark,
  computeExamResults,
  defaultPassMarks,
  type ExamStudentResult,
  type ReportType,
  type ResultStudent,
  type SubjectConfig,
} from './results.engine.js';
import {
  ClassSubject,
  Exam,
  ExamResult,
  ExamStudentNote,
  Mark,
  Subject,
  type ExamDoc,
  type ExamResultAttrs,
  type MarkDoc,
} from './results.models.js';
import type {
  CopyClassSubjectsInput,
  CorrectMarkInput,
  CreateExamInput,
  CreateSubjectInput,
  MarkItem,
  NoteItem,
  PutClassSubjectsInput,
  ReportQuery,
  ResultSettingsInput,
  ResultsQuery,
  UpdateExamInput,
  UpdateSubjectInput,
} from './results.schemas.js';

/* ---------- Helpers ---------- */

/** A teacher works only with the sections assigned to them; the Admin with all. */
const ownsSection = (user: AuthUser, sectionId: string): boolean =>
  user.role === 'ADMIN' || user.assignedSectionIds.includes(sectionId);

export async function findExam(id: string, session?: ClientSession | null): Promise<ExamDoc> {
  const exam = await Exam.findById(id).session(session ?? null);
  if (!exam || exam.isDeleted) throw new AppError('EXAM_NOT_FOUND', 'Exam not found.');
  return exam;
}

const subjectsOf = (exam: ExamDoc, classId: string): SubjectConfig[] =>
  exam.subjectsSnapshot.find((c) => c.classId === classId)?.subjects ?? [];

interface SectionInfo {
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  label: string;
}

async function sectionsOfClasses(classIds: string[]): Promise<SectionInfo[]> {
  const classes = await SchoolClass.find({ _id: { $in: classIds } })
    .sort({ sortOrder: 1 })
    .lean();
  return classes.flatMap((c: ClassAttrs) =>
    c.sections.map((s) => ({
      classId: c._id,
      className: c.name,
      sectionId: s._id,
      sectionName: s.name,
      label: `${c.shortName ?? c.name}-${s.name}`,
    })),
  );
}

async function teacherNames(): Promise<Map<string, string>> {
  const teachers = await User.find(
    { role: 'TEACHER', isActive: true },
    { fullName: 1, assignedSectionIds: 1 },
  ).lean();
  const map = new Map<string, string>();
  for (const t of teachers) for (const id of t.assignedSectionIds) map.set(id, t.fullName);
  return map;
}

/* ---------- Result settings ---------- */

export async function getResultSettings() {
  return (await getSettings()).toObject().results;
}

export function updateResultSettings(user: AuthUser, input: ResultSettingsInput) {
  return withTransaction(async (session) => {
    const settings = await getSettings(session);
    const before = settings.toObject().results;
    const merged = { ...before, ...input, card: { ...before.card, ...(input.card ?? {}) } };
    settings.set('results', merged);
    await settings.save({ session });
    const after = settings.toObject().results;
    await writeAudit(session, {
      action: 'RESULT_SETTINGS_UPDATE',
      userId: user.id,
      entity: 'settings',
      entityId: settings._id,
      ...diffFields(before as never, after as never),
    });
    return after;
  });
}

/* ---------- Subjects ---------- */

export const listSubjects = () =>
  Subject.find({ isDeleted: { $ne: true } }).sort({ order: 1, name: 1 });

export function createSubject(user: AuthUser, input: CreateSubjectInput) {
  return withTransaction(async (session) => {
    const order = input.order ?? (await Subject.countDocuments().session(session));
    // A deleted subject with this name comes back (names are unique, in any letter case).
    const subject =
      (await Subject.findOne({ name: input.name, isDeleted: true })
        .collation({ locale: 'en', strength: 2 })
        .session(session)) ?? new Subject({ createdBy: user.id });
    subject.set({ ...input, order, active: true, isDeleted: false });
    await subject.save({ session });
    await writeAudit(session, {
      action: 'SUBJECT_CHANGE',
      userId: user.id,
      entity: 'subject',
      entityId: subject._id,
      after: { name: subject.name },
    });
    return subject;
  });
}

export function updateSubject(user: AuthUser, id: string, input: UpdateSubjectInput) {
  return withTransaction(async (session) => {
    const subject = await Subject.findById(id).session(session);
    if (!subject || subject.isDeleted) throw new AppError('NOT_FOUND', 'Subject not found.');
    const before = { name: subject.name, nameUrdu: subject.nameUrdu, active: subject.active };
    subject.set(input);
    await subject.save({ session });
    await writeAudit(session, {
      action: 'SUBJECT_CHANGE',
      userId: user.id,
      entity: 'subject',
      entityId: id,
      ...diffFields(before, {
        name: subject.name,
        nameUrdu: subject.nameUrdu,
        active: subject.active,
      }),
    });
    return subject;
  });
}

/* ---------- Class subjects ---------- */

export const listClassSubjects = (sessionId: string, classId?: string) =>
  ClassSubject.find({ sessionId, ...(classId && { classId }), isDeleted: false }).sort({
    classId: 1,
    order: 1,
  });

async function replaceClassSubjects(
  user: AuthUser,
  sessionId: string,
  classId: string,
  list: PutClassSubjectsInput,
  session: ClientSession,
) {
  if (!(await AcademicSession.exists({ _id: sessionId }).session(session))) {
    throw new AppError('NOT_FOUND', 'Session not found.');
  }
  if (!(await SchoolClass.exists({ _id: classId }).session(session))) {
    throw new AppError('NOT_FOUND', 'Class not found.');
  }
  const ids = list.map((s) => s.subjectId);
  const found = await Subject.countDocuments({ _id: { $in: ids } }).session(session);
  if (found !== ids.length) throw new AppError('NOT_FOUND', 'A subject was not found.');
  const { defaultPassPercent } = (await getSettings(session)).results;

  const existing = await ClassSubject.find({ sessionId, classId }).session(session);
  const before = existing
    .filter((c) => !c.isDeleted)
    .map((c) => ({ subjectId: c.subjectId, totalMarks: c.totalMarks, passMarks: c.passMarks }));
  for (const [index, item] of list.entries()) {
    const doc =
      existing.find((c) => c.subjectId === item.subjectId) ??
      new ClassSubject({ sessionId, classId, subjectId: item.subjectId, createdBy: user.id });
    doc.set({
      totalMarks: item.totalMarks,
      passMarks: item.passMarks ?? defaultPassMarks(item.totalMarks, defaultPassPercent),
      countInTotal: item.countInTotal,
      order: item.order ?? index,
      isDeleted: false,
    });
    if (doc.isNew || doc.isModified()) await doc.save({ session });
  }
  for (const doc of existing) {
    if (!ids.includes(doc.subjectId) && !doc.isDeleted) {
      doc.isDeleted = true;
      await doc.save({ session });
    }
  }
  await writeAudit(session, {
    action: 'CLASS_SUBJECTS_CHANGE',
    userId: user.id,
    entity: 'class',
    entityId: classId,
    before: { subjects: before },
    after: { subjects: list },
  });
  return ClassSubject.find({ sessionId, classId, isDeleted: false })
    .sort({ order: 1 })
    .session(session);
}

export const putClassSubjects = (
  user: AuthUser,
  sessionId: string,
  classId: string,
  list: PutClassSubjectsInput,
) => withTransaction((session) => replaceClassSubjects(user, sessionId, classId, list, session));

export function copyClassSubjects(user: AuthUser, input: CopyClassSubjectsInput) {
  return withTransaction(async (session) => {
    const source = await ClassSubject.find({
      sessionId: input.sessionId,
      classId: input.fromClassId,
      isDeleted: false,
    }).session(session);
    if (source.length === 0) {
      throw new AppError('NO_SUBJECTS_CONFIGURED', 'The class to copy from has no subjects.');
    }
    const list = source.map((s) => ({
      subjectId: s.subjectId,
      totalMarks: s.totalMarks,
      passMarks: s.passMarks,
      countInTotal: s.countInTotal,
      order: s.order,
    }));
    for (const classId of input.toClassIds.filter((id) => id !== input.fromClassId)) {
      await replaceClassSubjects(user, input.sessionId, classId, list, session);
    }
    return { copied: input.toClassIds.length };
  });
}

/* ---------- Exams ---------- */

export const listExams = (sessionId?: string) =>
  Exam.find({ isDeleted: false, ...(sessionId && { sessionId }) }).sort({ startDate: -1 });

async function assertClassesExist(classIds: string[], session: ClientSession) {
  const found = await SchoolClass.countDocuments({ _id: { $in: classIds } }).session(session);
  if (found !== new Set(classIds).size) throw new AppError('NOT_FOUND', 'A class was not found.');
}

export function createExam(user: AuthUser, input: CreateExamInput) {
  return withTransaction(async (session) => {
    if (!(await AcademicSession.exists({ _id: input.sessionId }).session(session))) {
      throw new AppError('NOT_FOUND', 'Session not found.');
    }
    await assertClassesExist(input.classIds, session);
    const [exam] = await Exam.create(
      [
        {
          ...input,
          classIds: [...new Set(input.classIds)],
          startDate: dateOnly(input.startDate),
          endDate: dateOnly(input.endDate),
          createdBy: user.id,
        },
      ],
      { session },
    );
    await writeAudit(session, {
      action: 'EXAM_CREATE',
      userId: user.id,
      entity: 'exam',
      entityId: exam!._id,
      after: { name: exam!.name, classIds: exam!.classIds },
    });
    return exam!;
  });
}

const assertDraft = (exam: ExamDoc) => {
  if (exam.status !== 'DRAFT') {
    throw new AppError('CONFLICT', 'Only a draft exam can be changed or deleted.');
  }
};

export function updateExam(user: AuthUser, id: string, input: UpdateExamInput) {
  return withTransaction(async (session) => {
    const exam = await findExam(id, session);
    assertDraft(exam);
    if (input.classIds) await assertClassesExist(input.classIds, session);
    const start = input.startDate ?? toYmd(exam.startDate);
    const end = input.endDate ?? toYmd(exam.endDate);
    if (start > end) {
      throw new AppError('VALIDATION_ERROR', 'The end date cannot be before the start date.');
    }
    const before = { name: exam.name, type: exam.type, classIds: [...exam.classIds] };
    exam.set({
      ...input,
      ...(input.classIds && { classIds: [...new Set(input.classIds)] }),
      startDate: dateOnly(start),
      endDate: dateOnly(end),
    });
    await exam.save({ session });
    await writeAudit(session, {
      action: 'EXAM_UPDATE',
      userId: user.id,
      entity: 'exam',
      entityId: id,
      ...diffFields(before, { name: exam.name, type: exam.type, classIds: [...exam.classIds] }),
    });
    return exam;
  });
}

/**
 * An Admin can delete a draft; the Super Admin any exam, also a published one. Its marks and
 * results then no longer show anywhere (reports, phones, parents) but stay in the database.
 */
export function deleteExam(user: AuthUser, id: string) {
  return withTransaction(async (session) => {
    const exam = await findExam(id, session);
    if (!user.isSuperAdmin) assertDraft(exam);
    exam.isDeleted = true;
    await exam.save({ session });
    await writeAudit(session, {
      action: 'EXAM_DELETE',
      userId: user.id,
      entity: 'exam',
      entityId: id,
      before: { name: exam.name, status: exam.status },
    });
    return { deleted: true };
  });
}

/** DRAFT -> MARKS_OPEN: copies the class subjects, grade scale and rules into the exam. */
export function openExam(user: AuthUser, id: string) {
  return withTransaction(async (session) => {
    const exam = await findExam(id, session);
    if (exam.status !== 'DRAFT') throw new AppError('CONFLICT', 'This exam is already open.');
    const [classSubjects, subjects, classes, settings] = await Promise.all([
      ClassSubject.find({
        sessionId: exam.sessionId,
        classId: { $in: exam.classIds },
        isDeleted: false,
      })
        .sort({ order: 1 })
        .session(session),
      Subject.find().session(session),
      SchoolClass.find({ _id: { $in: exam.classIds } }).session(session),
      getSettings(session),
    ]);
    const names = new Map(subjects.map((s) => [s._id, s]));
    const missing = classes.filter((c) => !classSubjects.some((cs) => cs.classId === c._id));
    if (missing.length > 0) {
      throw new AppError(
        'NO_SUBJECTS_CONFIGURED',
        `Add subjects first for: ${missing.map((c) => c.name).join(', ')}.`,
        { classIds: missing.map((c) => c._id) },
      );
    }
    exam.subjectsSnapshot = exam.classIds.map((classId) => ({
      classId,
      subjects: classSubjects
        .filter((cs) => cs.classId === classId)
        .map((cs, index) => ({
          subjectId: cs.subjectId,
          name: names.get(cs.subjectId)?.name ?? '?',
          nameUrdu: names.get(cs.subjectId)?.nameUrdu || null,
          totalMarks: cs.totalMarks,
          passMarks: cs.passMarks,
          countInTotal: cs.countInTotal,
          order: index,
        })),
    }));
    const rules = settings.toObject().results;
    exam.gradeScaleSnapshot = rules.gradeScale.map((b) => ({ ...b }));
    exam.ruleSnapshot = { positionsForPassedOnly: rules.positionsForPassedOnly };
    exam.status = 'MARKS_OPEN';
    exam.openedAt = new Date();
    await exam.save({ session });
    await writeAudit(session, {
      action: 'EXAM_OPEN',
      userId: user.id,
      entity: 'exam',
      entityId: id,
    });
    return exam;
  });
}

export function lockExam(user: AuthUser, id: string) {
  return withTransaction(async (session) => {
    const exam = await findExam(id, session);
    if (exam.status !== 'MARKS_OPEN') {
      throw new AppError('EXAM_NOT_OPEN', 'Only an exam open for marks can be locked.');
    }
    exam.status = 'LOCKED';
    exam.lockedAt = new Date();
    await exam.save({ session });
    await writeAudit(session, {
      action: 'EXAM_LOCK',
      userId: user.id,
      entity: 'exam',
      entityId: id,
    });
    return exam;
  });
}

export function reopenExam(user: AuthUser, id: string, reason: string) {
  return withTransaction(async (session) => {
    const exam = await findExam(id, session);
    if (exam.status === 'PUBLISHED') {
      throw new AppError('EXAM_ALREADY_PUBLISHED', 'A published result cannot be reopened.');
    }
    if (exam.status !== 'LOCKED')
      throw new AppError('CONFLICT', 'Only a locked exam can be reopened.');
    exam.status = 'MARKS_OPEN';
    exam.lockedAt = null;
    await exam.save({ session });
    await writeAudit(session, {
      action: 'EXAM_REOPEN',
      userId: user.id,
      entity: 'exam',
      entityId: id,
      reason,
    });
    return exam;
  });
}

/* ---------- Students of an exam ---------- */

type ExamStudent = ResultStudent;

/** Students in the exam's classes on its end date, in the section they were in on that date. */
async function examStudents(
  exam: ExamDoc,
  filter: { classId?: string; sectionId?: string } = {},
  user?: AuthUser,
): Promise<ExamStudent[]> {
  const date = toYmd(exam.endDate);
  const sections = (await sectionsOfClasses(exam.classIds))
    .filter((s) => !filter.classId || s.classId === filter.classId)
    .filter((s) => !filter.sectionId || s.sectionId === filter.sectionId)
    .filter((s) => !user || ownsSection(user, s.sectionId));
  const lists = await Promise.all(
    sections.map(async (s) => ({ s, students: await enrolledStudents(s.sectionId, date) })),
  );
  const ids = lists.flatMap((l) => l.students.map((st) => st._id));
  const fathers = new Map(
    (await Student.find({ _id: { $in: ids } }, { guardian: 1 }).lean()).map((s) => [
      s._id,
      s.guardian.fatherName,
    ]),
  );
  return lists.flatMap(({ s, students }) =>
    students.map((st) => ({
      studentId: st._id,
      studentName: st.fullName,
      fatherName: fathers.get(st._id) ?? '',
      admissionNo: st.admissionNo,
      classId: s.classId,
      className: s.className,
      sectionId: s.sectionId,
      sectionName: s.sectionName,
      rollNo: st.rollNo,
    })),
  );
}

/** Live results from the marks (before publishing). */
async function liveResults(
  exam: ExamDoc,
  filter: { classId?: string; sectionId?: string } = {},
  user?: AuthUser,
): Promise<ExamStudentResult[]> {
  const students = await examStudents(exam, filter, user);
  const ids = students.map((s) => s.studentId);
  const [marks, notes] = await Promise.all([
    Mark.find({ examId: exam._id, studentId: { $in: ids } }).lean(),
    ExamStudentNote.find({ examId: exam._id, studentId: { $in: ids } }).lean(),
  ]);
  // The roll number saved with the marks wins over today's.
  const rolls = new Map(marks.filter((m) => m.rollNo !== null).map((m) => [m.studentId, m.rollNo]));
  return computeExamResults({
    students: students.map((s) => ({ ...s, rollNo: rolls.get(s.studentId) ?? s.rollNo })),
    subjectsByClass: Object.fromEntries(exam.subjectsSnapshot.map((c) => [c.classId, c.subjects])),
    marks: marks,
    notes: notes,
    rules: exam.ruleSnapshot,
    gradeScale: exam.gradeScaleSnapshot,
  });
}

/* ---------- Marks ---------- */

export interface Rejected {
  studentId: string;
  subjectId: string;
  errorCode: ErrorCode;
  message: string;
  current?: unknown;
}

const reject = (item: { studentId: string; subjectId: string }, err: unknown): Rejected => {
  if (err instanceof AppError) {
    return {
      studentId: item.studentId,
      subjectId: item.subjectId,
      errorCode: err.code,
      message: err.message,
      ...(err.details?.current !== undefined && { current: err.details.current }),
    };
  }
  throw err;
};

/** Marks and notes may be saved only while the exam is open for marks. */
function assertOpen(exam: ExamDoc) {
  if (exam.status === 'MARKS_OPEN') return;
  if (exam.status === 'DRAFT') {
    throw new AppError('EXAM_NOT_OPEN', 'This exam is not open for marks yet.');
  }
  throw new AppError(
    'EXAM_LOCKED',
    exam.status === 'PUBLISHED'
      ? 'The result is published. Marks can no longer be changed here.'
      : 'Marks are locked for this exam. Ask the Admin.',
  );
}

const classCache = new WeakMap<ExamDoc, Map<string, string | null>>();

/** The student's class and section for this exam (on its end date). */
async function placementFor(exam: ExamDoc, studentId: string, session: ClientSession) {
  const student = await Student.findById(studentId, { current: 1, classHistory: 1 })
    .lean()
    .session(session);
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  const sectionId = sectionOnDate(historyOf(student), toYmd(exam.endDate));
  if (!sectionId) {
    throw new AppError('VALIDATION_ERROR', 'This student is not in a class of this exam.');
  }
  let cache = classCache.get(exam);
  if (!cache) classCache.set(exam, (cache = new Map<string, string | null>()));
  if (!cache.has(sectionId)) {
    const cls = await SchoolClass.findOne({ 'sections._id': sectionId }, { _id: 1 })
      .lean()
      .session(session);
    cache.set(sectionId, cls?._id ?? null);
  }
  const classId = cache.get(sectionId);
  if (!classId || !exam.classIds.includes(classId)) {
    throw new AppError('VALIDATION_ERROR', 'This student is not in a class of this exam.');
  }
  return {
    classId,
    sectionId,
    rollNo: student.current.sectionId === sectionId ? (student.current.rollNo ?? null) : null,
  };
}

function checkItem(
  exam: ExamDoc,
  classId: string,
  item: Pick<MarkItem, 'subjectId' | 'status' | 'obtained'>,
) {
  const subject = subjectsOf(exam, classId).find((s) => s.subjectId === item.subjectId);
  if (!subject)
    throw new AppError('VALIDATION_ERROR', 'This subject is not in this exam for the class.');
  if (item.status !== 'ENTERED') return null;
  if (item.obtained === null || item.obtained === undefined) {
    throw new AppError('INVALID_MARKS', 'Enter the marks, or mark the student absent.');
  }
  const check = checkMark(item.obtained, subject.totalMarks);
  if (check === 'MARKS_EXCEED_TOTAL') {
    throw new AppError('MARKS_EXCEED_TOTAL', `Marks cannot be more than ${subject.totalMarks}.`);
  }
  if (check === 'INVALID_MARKS') {
    throw new AppError('INVALID_MARKS', 'Marks can be whole numbers or end in .5 only.');
  }
  return item.obtained;
}

const sameMark = (doc: MarkDoc, status: string, obtained: number | null) =>
  doc.status === status && (doc.obtained ?? null) === obtained;

/**
 * Saves one mark. Idempotent by (exam, student, subject): a repeat of the same value is a
 * duplicate. A mark changed on the server since the phone pulled it is a VERSION_CONFLICT.
 */
export async function saveMark(
  user: AuthUser,
  exam: ExamDoc,
  item: MarkItem,
): Promise<{ mark: MarkDoc; duplicate: boolean }> {
  return withTransaction(async (session) => {
    const existing = await Mark.findOne({
      examId: exam._id,
      studentId: item.studentId,
      subjectId: item.subjectId,
    }).session(session);
    const placement = existing
      ? { classId: existing.classId, sectionId: existing.sectionId, rollNo: existing.rollNo }
      : await placementFor(exam, item.studentId, session);
    if (!ownsSection(user, placement.sectionId)) {
      throw new AppError('SECTION_NOT_ASSIGNED', 'This student is not in your sections.');
    }
    const obtained = checkItem(exam, placement.classId, item);
    if (existing) {
      if (sameMark(existing, item.status, obtained)) return { mark: existing, duplicate: true };
      if (item.version === undefined || item.version !== existing.version) {
        throw new AppError(
          'VERSION_CONFLICT',
          'Someone else changed this mark. Choose which value to keep.',
          { current: existing.toJSON() },
        );
      }
      existing.set({ status: item.status, obtained, enteredBy: user.id, enteredAt: new Date() });
      await existing.save({ session });
      return { mark: existing, duplicate: false };
    }
    const [mark] = await Mark.create(
      [
        {
          ...(item._id && { _id: item._id }),
          examId: exam._id,
          studentId: item.studentId,
          subjectId: item.subjectId,
          ...placement,
          status: item.status,
          obtained,
          enteredBy: user.id,
          enteredAt: new Date(),
          createdBy: user.id,
        },
      ],
      { session },
    );
    return { mark: mark!, duplicate: false };
  });
}

/** PUT /exams/:id/marks: each row on its own, so one bad row never blocks the others. */
export async function saveMarks(user: AuthUser, examId: string, items: MarkItem[]) {
  const exam = await findExam(examId);
  assertOpen(exam);
  const accepted: unknown[] = [];
  const rejected: Rejected[] = [];
  for (const item of items) {
    try {
      accepted.push((await saveMark(user, exam, item)).mark.toJSON());
    } catch (err) {
      rejected.push(reject(item, err));
    }
  }
  return { accepted, rejected };
}

/** One mark from the phone's outbox (SAVE_MARK). Throws the row's error. */
export async function saveMarkFromSync(user: AuthUser, examId: string, item: MarkItem) {
  const exam = await findExam(examId);
  assertOpen(exam);
  return saveMark(user, exam, item);
}

export async function listMarks(
  user: AuthUser,
  examId: string,
  query: { sectionId?: string; subjectId?: string },
) {
  await findExam(examId);
  if (query.sectionId && !ownsSection(user, query.sectionId)) {
    throw new AppError('SECTION_NOT_ASSIGNED', 'This section is not one of yours.');
  }
  return Mark.find({
    examId,
    ...(query.sectionId
      ? { sectionId: query.sectionId }
      : user.role === 'TEACHER' && { sectionId: { $in: user.assignedSectionIds } }),
    ...(query.subjectId && { subjectId: query.subjectId }),
  });
}

/* ---------- Character, remarks and indicators ---------- */

export async function saveNote(user: AuthUser, exam: ExamDoc, item: NoteItem) {
  return withTransaction(async (session) => {
    const existing = await ExamStudentNote.findOne({
      examId: exam._id,
      studentId: item.studentId,
    }).session(session);
    const placement = existing
      ? { classId: existing.classId, sectionId: existing.sectionId }
      : await placementFor(exam, item.studentId, session);
    if (!ownsSection(user, placement.sectionId)) {
      throw new AppError('SECTION_NOT_ASSIGNED', 'This student is not in your sections.');
    }
    const values = {
      character: item.character,
      regularity: item.regularity,
      remarks: item.remarks,
      indicators: item.indicators,
    };
    if (existing) {
      if (item.version !== undefined && item.version !== existing.version) {
        throw new AppError('VERSION_CONFLICT', 'Someone else changed this note.', {
          current: existing.toJSON(),
        });
      }
      existing.set(values);
      existing.markModified('indicators');
      await existing.save({ session });
      return existing;
    }
    const [note] = await ExamStudentNote.create(
      [
        {
          ...(item._id && { _id: item._id }),
          examId: exam._id,
          studentId: item.studentId,
          classId: placement.classId,
          sectionId: placement.sectionId,
          ...values,
          createdBy: user.id,
        },
      ],
      { session },
    );
    return note!;
  });
}

export async function saveNotes(user: AuthUser, examId: string, items: NoteItem[]) {
  const exam = await findExam(examId);
  assertOpen(exam);
  const accepted: unknown[] = [];
  const rejected: Rejected[] = [];
  for (const item of items) {
    try {
      accepted.push((await saveNote(user, exam, item)).toJSON());
    } catch (err) {
      rejected.push(reject({ studentId: item.studentId, subjectId: '' }, err));
    }
  }
  return { accepted, rejected };
}

export async function saveNoteFromSync(user: AuthUser, examId: string, item: NoteItem) {
  const exam = await findExam(examId);
  assertOpen(exam);
  return saveNote(user, exam, item);
}

/* ---------- Progress ---------- */

export async function examProgress(user: AuthUser, examId: string) {
  const exam = await findExam(examId);
  const [sections, teachers] = await Promise.all([
    sectionsOfClasses(exam.classIds),
    teacherNames(),
  ]);
  const date = toYmd(exam.endDate);
  const mine = sections.filter((s) => ownsSection(user, s.sectionId));
  const rows = await Promise.all(
    mine.map(async (s) => {
      const students = await enrolledStudents(s.sectionId, date);
      const ids = students.map((st) => st._id);
      const marks = await Mark.find(
        { examId, studentId: { $in: ids } },
        { subjectId: 1, studentId: 1 },
      ).lean();
      return {
        classId: s.classId,
        sectionId: s.sectionId,
        label: s.label,
        teacherName: teachers.get(s.sectionId) ?? null,
        students: ids.length,
        subjects: subjectsOf(exam, s.classId).map((sub) => ({
          subjectId: sub.subjectId,
          name: sub.name,
          done: marks.filter((m) => m.subjectId === sub.subjectId).length,
          total: ids.length,
        })),
      };
    }),
  );
  return { status: exam.status, sections: rows };
}

/* ---------- Publish ---------- */

/** Present (or late) days out of the days marked for the student during the exam. */
async function attendancePercents(exam: ExamDoc, students: ExamStudentResult[]) {
  const sheets = await AttendanceSheet.find(
    {
      sectionId: { $in: [...new Set(students.map((s) => s.sectionId))] },
      date: { $gte: toYmd(exam.startDate), $lte: toYmd(exam.endDate) },
    },
    { entries: 1 },
  ).lean();
  const counts = new Map<string, { present: number; marked: number }>();
  for (const sheet of sheets) {
    for (const entry of sheet.entries) {
      const c = counts.get(entry.studentId) ?? { present: 0, marked: 0 };
      c.marked += 1;
      if (entry.status === 'PRESENT' || entry.status === 'LATE') c.present += 1;
      counts.set(entry.studentId, c);
    }
  }
  const percents = new Map<string, number>();
  for (const [id, c] of counts) {
    if (c.marked > 0) percents.set(id, Math.round((c.present * 10000) / c.marked) / 100);
  }
  return percents;
}

export interface MissingMarks {
  classId: string;
  sectionId: string;
  label: string;
  subjectId: string;
  subjectName: string;
  missing: number;
}

function missingMarks(results: ExamStudentResult[], sections: SectionInfo[]): MissingMarks[] {
  const map = new Map<string, MissingMarks>();
  for (const r of results) {
    for (const subjectId of r.missingSubjectIds) {
      const key = `${r.sectionId}:${subjectId}`;
      const row = map.get(key) ?? {
        classId: r.classId,
        sectionId: r.sectionId,
        label: sections.find((s) => s.sectionId === r.sectionId)?.label ?? r.sectionName,
        subjectId,
        subjectName: r.subjects.find((s) => s.subjectId === subjectId)?.name ?? '',
        missing: 0,
      };
      row.missing += 1;
      map.set(key, row);
    }
  }
  return [...map.values()];
}

const resultFields = (r: ExamStudentResult) => ({
  studentName: r.studentName,
  fatherName: r.fatherName,
  admissionNo: r.admissionNo,
  classId: r.classId,
  className: r.className,
  sectionId: r.sectionId,
  sectionName: r.sectionName,
  rollNo: r.rollNo,
  subjects: r.subjects,
  totalMarks: r.totalMarks,
  obtainedMarks: r.obtainedMarks,
  percentage: r.percentage,
  grade: r.grade,
  remark: r.remark,
  result: r.result,
  failedSubjectIds: r.failedSubjectIds,
  absentSubjectIds: r.absentSubjectIds,
  classPosition: r.classPosition,
  sectionPosition: r.sectionPosition,
  character: r.character,
  regularity: r.regularity,
  remarks: r.remarks,
  indicators: r.indicators,
});

/**
 * LOCKED -> PUBLISHED. Every student must have a status in every subject. Results, the
 * header and the status are written in one transaction.
 */
export async function publishExam(user: AuthUser, id: string) {
  const exam = await findExam(id);
  if (exam.status === 'PUBLISHED') {
    throw new AppError('EXAM_ALREADY_PUBLISHED', 'This result is already published.');
  }
  if (exam.status !== 'LOCKED') {
    throw new AppError('EXAM_NOT_OPEN', 'Lock the marks before publishing the result.');
  }
  const results = await liveResults(exam);
  const sections = await sectionsOfClasses(exam.classIds);
  const missing = missingMarks(results, sections);
  if (missing.length > 0) {
    throw new AppError('RESULT_INCOMPLETE', 'Some marks are missing.', { missing });
  }
  const [attendance, teachers] = await Promise.all([
    attendancePercents(exam, results),
    teacherNames(),
  ]);

  const published = await withTransaction(async (session) => {
    const fresh = await findExam(id, session);
    if (fresh.status !== 'LOCKED' || fresh.version !== exam.version) {
      throw new AppError('CONFLICT', 'The exam changed meanwhile. Try again.');
    }
    const settings = await getSettings(session);
    fresh.headerSnapshot = {
      schoolName: settings.schoolName,
      logoUrl: settings.logoUrl,
      principalName: settings.certificate.principalName,
      designation: settings.certificate.designation,
      signatureUrl: settings.certificate.printSignature ? settings.certificate.signatureUrl : null,
    };
    await insertManySynced(
      ExamResult,
      results.map((r) => ({
        examId: id,
        studentId: r.studentId,
        ...resultFields(r),
        attendancePercent: attendance.get(r.studentId) ?? null,
        classTeacherName: teachers.get(r.sectionId) ?? '',
        revision: 1,
        revisedAt: null,
        createdBy: user.id,
      })),
      session,
    );
    fresh.status = 'PUBLISHED';
    fresh.publishedAt = new Date();
    fresh.publishedBy = user.id;
    await fresh.save({ session });
    await writeAudit(session, {
      action: 'EXAM_PUBLISH',
      userId: user.id,
      entity: 'exam',
      entityId: id,
      after: { students: results.length },
    });
    return fresh;
  });
  resultPublished(
    published.name,
    results.map((r) => r.studentId),
  );
  return published;
}

/* ---------- Correction after publishing ---------- */

/** Changes one mark of a published result and recomputes the class (positions too). */
export function correctMark(
  user: AuthUser,
  examId: string,
  studentId: string,
  input: CorrectMarkInput,
) {
  return withTransaction(async (session) => {
    const exam = await findExam(examId, session);
    if (exam.status !== 'PUBLISHED') {
      throw new AppError('CONFLICT', 'Only a published result is corrected this way.');
    }
    const target = await ExamResult.findOne({ examId, studentId }).session(session);
    if (!target) throw new AppError('NOT_FOUND', 'This student is not in the result.');
    const obtained = checkItem(exam, target.classId, input);
    const mark = await Mark.findOne({ examId, studentId, subjectId: input.subjectId }).session(
      session,
    );
    const before = { status: mark?.status ?? null, obtained: mark?.obtained ?? null };
    if (mark) {
      mark.set({ status: input.status, obtained, enteredBy: user.id, enteredAt: new Date() });
      await mark.save({ session });
    } else {
      await Mark.create(
        [
          {
            examId,
            studentId,
            subjectId: input.subjectId,
            classId: target.classId,
            sectionId: target.sectionId,
            rollNo: target.rollNo,
            status: input.status,
            obtained,
            enteredBy: user.id,
            enteredAt: new Date(),
            createdBy: user.id,
          },
        ],
        { session },
      );
    }

    // Recompute the whole class from the frozen student details and the marks.
    const classResults = await ExamResult.find({ examId, classId: target.classId }).session(
      session,
    );
    const ids = classResults.map((r) => r.studentId);
    const marks = await Mark.find({ examId, studentId: { $in: ids } })
      .lean()
      .session(session);
    const recomputed = computeExamResults({
      students: classResults.map((r) => ({
        studentId: r.studentId,
        studentName: r.studentName,
        fatherName: r.fatherName,
        admissionNo: r.admissionNo,
        classId: r.classId,
        className: r.className,
        sectionId: r.sectionId,
        sectionName: r.sectionName,
        rollNo: r.rollNo,
      })),
      subjectsByClass: { [target.classId]: subjectsOf(exam, target.classId) },
      marks: marks,
      notes: classResults.map((r) => ({
        studentId: r.studentId,
        character: r.character,
        remarks: r.remarks,
        regularity: r.regularity,
        indicators: r.indicators,
      })),
      rules: exam.ruleSnapshot,
      gradeScale: exam.gradeScaleSnapshot,
    });
    for (const doc of classResults) {
      const fresh = recomputed.find((r) => r.studentId === doc.studentId)!;
      const fields = resultFields(fresh);
      const changed =
        JSON.stringify(fields) !==
        JSON.stringify(resultFields(doc.toObject() as unknown as ExamStudentResult));
      if (doc.studentId === studentId) {
        doc.set({ ...fields, revision: doc.revision + 1, revisedAt: new Date() });
        await doc.save({ session });
      } else if (changed) {
        // Another student's position moved; their marks are unchanged.
        doc.set({ classPosition: fresh.classPosition, sectionPosition: fresh.sectionPosition });
        await doc.save({ session });
      }
    }
    await writeAudit(session, {
      action: 'MARK_CORRECTION',
      userId: user.id,
      entity: 'exam_result',
      entityId: target._id,
      before: { subjectId: input.subjectId, ...before },
      after: { subjectId: input.subjectId, status: input.status, obtained },
      reason: input.reason,
    });
    return ExamResult.findById(target._id).session(session);
  });
}

/* ---------- Results and reports ---------- */

type ResultLike = ExamStudentResult | (ExamResultAttrs & { complete?: boolean });

export async function examResults(
  user: AuthUser,
  examId: string,
  query: ResultsQuery,
): Promise<{ status: string; published: boolean; results: ResultLike[] }> {
  const exam = await findExam(examId);
  if (query.sectionId && !ownsSection(user, query.sectionId)) {
    throw new AppError('SECTION_NOT_ASSIGNED', 'This section is not one of yours.');
  }
  if (exam.status === 'PUBLISHED') {
    const results = await ExamResult.find({
      examId,
      ...(query.classId && { classId: query.classId }),
      ...(query.sectionId
        ? { sectionId: query.sectionId }
        : user.role === 'TEACHER' && { sectionId: { $in: user.assignedSectionIds } }),
    }).lean();
    return {
      status: exam.status,
      published: true,
      results: results.map((r) => ({ ...r, complete: true })),
    };
  }
  if (exam.status === 'DRAFT') return { status: exam.status, published: false, results: [] };
  return { status: exam.status, published: false, results: await liveResults(exam, query, user) };
}

export async function studentResult(user: AuthUser, examId: string, studentId: string) {
  const exam = await findExam(examId);
  const all =
    exam.status === 'PUBLISHED'
      ? await ExamResult.find({ examId, studentId }).lean()
      : (await liveResults(exam, {}, user)).filter((r) => r.studentId === studentId);
  const result = all[0];
  if (!result) throw new AppError('NOT_FOUND', 'No result for this student in this exam.');
  if (!ownsSection(user, result.sectionId)) {
    throw new AppError('SECTION_NOT_ASSIGNED', 'This student is not in your sections.');
  }
  return result;
}

export async function examReport(
  user: AuthUser,
  examId: string,
  type: ReportType,
  query: ReportQuery,
) {
  const exam = await findExam(examId);
  const { results, published } = await examResults(user, examId, {
    classId: query.classId,
    sectionId: query.sectionId,
  });
  return {
    published,
    report: buildReport(type, results as ExamStudentResult[], {
      ...query,
      subjects: subjectsOf(exam, query.classId),
      gradeScale: exam.gradeScaleSnapshot,
    }),
  };
}
