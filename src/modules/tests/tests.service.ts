import type { ClientSession } from 'mongoose';
import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { dateOnly, todayString, toYmd } from '../../common/utils/dates.js';
import { withTransaction } from '../../db/transaction.js';
import { SchoolClass } from '../classes/classes.model.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { getSettings } from '../settings/settings.service.js';
import { Student } from '../students/students.model.js';
import { User } from '../users/users.model.js';
import {
  checkTestMark,
  classReport,
  studentReport,
  subjectKeyOf,
  summarizeTest,
  teacherReport,
  testsOverview,
  type TestInfo,
  type TestMarkInfo,
} from './tests.engine.js';
import { Test, TestMark, type TestDoc, type TestMarkDoc } from './tests.models.js';
import type {
  CorrectTestMarkInput,
  CreateTestInput,
  ListTestsQuery,
  TestFiltersInput,
  TestMarkItem,
  UpdateTestInput,
} from './tests.schemas.js';

/*
 * Tests module. Every active teacher and the Admin can create a test for ANY class and section
 * (this wider access is for tests only). A teacher sees and changes only their own tests; the
 * Admin sees all of them, and alone can reopen, correct and delete a submitted test.
 */

const isAdmin = (user: AuthUser) => user.role === 'ADMIN';
const DELETED_MESSAGE = 'This test was deleted by the Admin. Your last changes were not saved.';

/* ---------- Finding things ---------- */

/** A test this user may see. Another teacher's test is "not found", never "forbidden". */
async function findTest(user: AuthUser, id: string, session?: ClientSession): Promise<TestDoc> {
  const test = await Test.findById(id).session(session ?? null);
  if (!test || (!isAdmin(user) && test.teacherId !== user.id)) {
    throw new AppError('TEST_NOT_FOUND', 'Test not found.');
  }
  if (test.isDeleted) {
    throw new AppError(
      'TEST_NOT_FOUND',
      test.deletedBy && test.deletedBy !== user.id ? DELETED_MESSAGE : 'Test not found.',
    );
  }
  return test;
}

function assertOpen(test: TestDoc) {
  if (test.status === 'SUBMITTED') {
    throw new AppError('TEST_SUBMITTED', 'This test is submitted. Only the Admin can change it.');
  }
}

async function currentSession(session?: ClientSession) {
  const settings = await getSettings(session);
  const current = settings.currentSessionId
    ? await AcademicSession.findById(settings.currentSessionId).session(session ?? null)
    : null;
  if (!current) throw new AppError('VALIDATION_ERROR', 'Set the current academic session first.');
  return current;
}

/** Today by default; a past day of the current session is allowed, a future day is not. */
async function checkDate(ymd: string | undefined, session?: ClientSession) {
  const day = ymd ?? todayString();
  if (day > todayString()) {
    throw new AppError('TEST_DATE_IN_FUTURE', 'The test date cannot be in the future.');
  }
  const current = await currentSession(session);
  if (day < toYmd(current.startDate)) {
    throw new AppError('VALIDATION_ERROR', 'The test date must be in the current session.', {
      fields: { testDate: 'The test date must be in the current session.' },
    });
  }
  return { testDate: dateOnly(day), sessionId: current._id };
}

/** Class and section names; the section must belong to the class. */
async function placement(classId: string, sectionId: string | null, session?: ClientSession) {
  const cls = await SchoolClass.findById(classId).session(session ?? null);
  if (!cls) throw new AppError('NOT_FOUND', 'Class not found.');
  if (sectionId === null) return { className: cls.name, sectionName: '' };
  const section = cls.sections.find((s) => s._id === sectionId);
  if (!section) throw new AppError('NOT_FOUND', 'Section not found in this class.');
  return { className: cls.name, sectionName: section.name };
}

const sectionNames = async (classId: string) =>
  new Map(
    ((await SchoolClass.findById(classId, { sections: 1 }).lean())?.sections ?? []).map((s) => [
      s._id,
      s.name,
    ]),
  );

const activeIn = (test: Pick<TestDoc, 'classId' | 'sectionId'>) => ({
  status: 'ACTIVE' as const,
  'current.classId': test.classId,
  ...(test.sectionId && { 'current.sectionId': test.sectionId }),
});

/**
 * The students who must have marks or Absent: active in the class (and section) and admitted on
 * or before the test day. Someone who already has a mark stays in the test even after leaving.
 */
async function requiredStudentIds(test: TestDoc, session?: ClientSession) {
  const students = await Student.find(
    {
      ...activeIn(test),
      $or: [
        { admissionDate: { $lte: test.testDate } },
        { admissionDate: { $exists: false } },
        { admissionDate: null },
      ],
    },
    { _id: 1 },
  )
    .session(session ?? null)
    .lean();
  return students.map((s) => s._id);
}

const liveMarks = (testId: string, session?: ClientSession) =>
  TestMark.find({ testId, isDeleted: false }).session(session ?? null);

const asInfo = (t: TestDoc | (TestDoc & object)): TestInfo => ({
  _id: t._id,
  type: t.type,
  status: t.status,
  subjectName: t.subjectName,
  subjectKey: t.subjectKey,
  testDate: toYmd(t.testDate),
  totalMarks: t.totalMarks,
  classId: t.classId,
  sectionId: t.sectionId,
  teacherId: t.teacherId,
  teacherName: t.teacherName,
  topic: t.topic,
});

const markInfo = (m: TestMarkDoc): TestMarkInfo => ({
  testId: m.testId,
  studentId: m.studentId,
  studentName: m.studentName,
  rollNo: m.rollNo,
  sectionName: m.sectionName,
  status: m.status,
  obtained: m.obtained,
});

/* ---------- Tests ---------- */

/** Idempotent by _id: the same test sent twice from a phone is created once. */
export async function createTest(
  user: AuthUser,
  input: CreateTestInput,
): Promise<{ test: TestDoc; duplicate: boolean }> {
  if (input._id) {
    const existing = await Test.findById(input._id);
    if (existing) {
      if (existing.teacherId !== user.id && !isAdmin(user)) {
        throw new AppError('CONFLICT', 'This test id is already used.');
      }
      if (existing.isDeleted) await findTest(user, existing._id);
      return { test: existing, duplicate: true };
    }
  }
  return withTransaction(async (session) => {
    const { testDate, sessionId } = await checkDate(input.testDate, session);
    const names = await placement(input.classId, input.sectionId, session);
    const [test] = await Test.create(
      [
        {
          ...(input._id && { _id: input._id }),
          sessionId,
          type: input.type,
          classId: input.classId,
          sectionId: input.sectionId,
          ...names,
          subjectName: input.subjectName,
          subjectKey: subjectKeyOf(input.subjectName),
          topic: input.topic,
          testDate,
          totalMarks: input.totalMarks,
          // Always the signed-in user, never something sent in the request.
          teacherId: user.id,
          teacherName: user.fullName,
          createdBy: user.id,
        },
      ],
      { session },
    );
    return { test: test!, duplicate: false };
  });
}

export async function updateTest(user: AuthUser, id: string, input: UpdateTestInput) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    assertOpen(test);
    if (input.version !== test.version) {
      throw new AppError('VERSION_CONFLICT', 'This test was changed on another device.', {
        current: test.toJSON(),
      });
    }
    const marks = await liveMarks(id, session);
    const classId = input.classId ?? test.classId;
    const sectionId = input.sectionId !== undefined ? input.sectionId : test.sectionId;
    if ((classId !== test.classId || sectionId !== test.sectionId) && marks.length > 0) {
      throw new AppError(
        'CONFLICT',
        'Class and section can be changed only while no marks are entered.',
      );
    }
    if (input.totalMarks !== undefined) {
      const highest = Math.max(0, ...marks.map((m) => m.obtained ?? 0));
      if (input.totalMarks < highest) {
        throw new AppError(
          'TOTAL_BELOW_ENTERED_MARKS',
          `Total marks cannot be less than ${highest}, the highest mark entered.`,
          { highest },
        );
      }
      test.totalMarks = input.totalMarks;
    }
    if (classId !== test.classId || sectionId !== test.sectionId) {
      Object.assign(test, { classId, sectionId }, await placement(classId, sectionId, session));
    }
    if (input.testDate) {
      const { testDate, sessionId } = await checkDate(input.testDate, session);
      Object.assign(test, { testDate, sessionId });
    }
    if (input.subjectName) {
      test.subjectName = input.subjectName;
      test.subjectKey = subjectKeyOf(input.subjectName);
    }
    if (input.type) test.type = input.type;
    if (input.topic !== undefined) test.topic = input.topic;
    await test.save({ session });
    return test;
  });
}

/** From a phone: create, or update when it exists (last change of the owner wins). */
export async function saveTestFromSync(
  user: AuthUser,
  input: CreateTestInput & { _id: string; version?: number },
) {
  const existing = await Test.findById(input._id);
  if (!existing) return createTest(user, input);
  const test = await findTest(user, input._id);
  if (test.status === 'SUBMITTED') return { test, duplicate: true };
  const { _id: _ignored, version: _v, ...changes } = input;
  return {
    test: await updateTest(user, input._id, { ...changes, version: test.version }),
    duplicate: false,
  };
}

export async function deleteTest(user: AuthUser, id: string, reason?: string) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    if (!isAdmin(user)) {
      assertOpen(test);
    } else if (!reason || reason.length < 3) {
      throw new AppError('VALIDATION_ERROR', 'Give a reason.', {
        fields: { reason: 'Give a reason.' },
      });
    }
    test.isDeleted = true;
    test.deletedBy = user.id;
    await test.save({ session });
    await writeAudit(session, {
      action: 'TEST_DELETE',
      userId: user.id,
      entity: 'test',
      entityId: id,
      before: { subject: test.subjectName, class: test.className, status: test.status },
      ...(reason && { reason }),
    });
    return test;
  });
}

/* ---------- Marks ---------- */

interface Rejected {
  studentId: string;
  code: 'MARKS_EXCEED_TOTAL' | 'INVALID_MARKS' | 'STUDENT_NOT_IN_CLASS';
  message: string;
}

function markProblem(item: TestMarkItem, totalMarks: number): Rejected | null {
  if (item.status !== 'PRESENT') return null;
  if (item.obtained === null) {
    return { studentId: item.studentId, code: 'INVALID_MARKS', message: 'Enter the marks.' };
  }
  const check = checkTestMark(item.obtained, totalMarks);
  if (check === 'MARKS_EXCEED_TOTAL') {
    return { studentId: item.studentId, code: check, message: `Maximum is ${totalMarks}` };
  }
  if (check === 'INVALID_MARKS') {
    return {
      studentId: item.studentId,
      code: check,
      message: 'Whole or half marks only (15 or 15.5).',
    };
  }
  return null;
}

/** Writes accepted marks. A new mark copies the student's name, roll number and section. */
async function writeMarks(test: TestDoc, items: TestMarkItem[], session: ClientSession) {
  const existing = new Map(
    (
      await TestMark.find({
        testId: test._id,
        studentId: { $in: items.map((i) => i.studentId) },
      }).session(session)
    ).map((m) => [m.studentId, m]),
  );
  const missing = items.filter((i) => !existing.has(i.studentId)).map((i) => i.studentId);
  const students = new Map(
    (
      await Student.find({ _id: { $in: missing }, ...activeIn(test) }, { fullName: 1, current: 1 })
        .session(session)
        .lean()
    ).map((s) => [s._id, s]),
  );
  const names = await sectionNames(test.classId);
  const accepted: TestMarkDoc[] = [];
  const rejected: Rejected[] = [];
  for (const item of items) {
    const problem = markProblem(item, test.totalMarks);
    if (problem) {
      rejected.push(problem);
      continue;
    }
    const values = {
      status: item.status === 'EMPTY' ? ('ABSENT' as const) : item.status,
      obtained: item.status === 'PRESENT' ? item.obtained : null,
      isDeleted: item.status === 'EMPTY',
    };
    const mark = existing.get(item.studentId);
    if (mark) {
      if (
        mark.status !== values.status ||
        mark.obtained !== values.obtained ||
        mark.isDeleted !== values.isDeleted
      ) {
        Object.assign(mark, values);
        await mark.save({ session });
      }
      accepted.push(mark);
      continue;
    }
    const student = students.get(item.studentId);
    if (!student) {
      rejected.push({
        studentId: item.studentId,
        code: 'STUDENT_NOT_IN_CLASS',
        message: 'This student is not in the class of this test.',
      });
      continue;
    }
    if (item.status === 'EMPTY') continue;
    const [created] = await TestMark.create(
      [
        {
          ...(item._id && { _id: item._id }),
          testId: test._id,
          teacherId: test.teacherId,
          studentId: item.studentId,
          studentName: student.fullName,
          rollNo: student.current.rollNo ?? null,
          sectionId: student.current.sectionId,
          sectionName: names.get(student.current.sectionId) ?? '',
          ...values,
        },
      ],
      { session },
    );
    accepted.push(created!);
  }
  return { accepted, rejected };
}

/** Bulk save while in progress. Accepted and rejected rows come back separately. */
export async function putMarks(user: AuthUser, id: string, items: TestMarkItem[]) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    assertOpen(test);
    return writeMarks(test, items, session);
  });
}

/** One mark from a phone; a refused mark is an error so it stays visible on the phone. */
export async function saveMarkFromSync(user: AuthUser, testId: string, item: TestMarkItem) {
  const { accepted, rejected } = await putMarks(user, testId, [item]);
  if (rejected[0]) throw new AppError(rejected[0].code, rejected[0].message);
  return accepted[0] ?? null;
}

/** Fails with TEST_INCOMPLETE and the number of students without marks (unless markAbsent). */
export async function submitTest(user: AuthUser, id: string, markAbsent = false) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    if (test.status === 'SUBMITTED') return { test, duplicate: true };
    const done = new Set((await liveMarks(id, session)).map((m) => m.studentId));
    const missing = (await requiredStudentIds(test, session)).filter((s) => !done.has(s));
    if (missing.length > 0 && !markAbsent) {
      throw new AppError(
        'TEST_INCOMPLETE',
        `${missing.length} ${missing.length === 1 ? 'student has' : 'students have'} no marks.`,
        { missing: missing.length, studentIds: missing },
      );
    }
    if (missing.length > 0) {
      await writeMarks(
        test,
        missing.map((studentId) => ({ studentId, status: 'ABSENT', obtained: null })),
        session,
      );
    }
    test.status = 'SUBMITTED';
    test.submittedAt = new Date();
    await test.save({ session });
    return { test, duplicate: false };
  });
}

export async function reopenTest(user: AuthUser, id: string, reason: string) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    if (test.status !== 'SUBMITTED') {
      throw new AppError('CONFLICT', 'Only a submitted test can be reopened.');
    }
    test.status = 'IN_PROGRESS';
    test.submittedAt = null;
    await test.save({ session });
    await writeAudit(session, {
      action: 'TEST_REOPEN',
      userId: user.id,
      entity: 'test',
      entityId: id,
      reason,
    });
    return test;
  });
}

/** Admin: change one mark of any test, with a reason; old and new value go to the audit log. */
export async function correctMark(user: AuthUser, id: string, input: CorrectTestMarkInput) {
  return withTransaction(async (session) => {
    const test = await findTest(user, id, session);
    const before = await TestMark.findOne({ testId: id, studentId: input.studentId }).session(
      session,
    );
    const { accepted, rejected } = await writeMarks(
      test,
      [{ studentId: input.studentId, status: input.status, obtained: input.obtained }],
      session,
    );
    if (rejected[0]) throw new AppError(rejected[0].code, rejected[0].message);
    const mark = accepted[0]!;
    const value = (m: { status: string; obtained: number | null; isDeleted?: boolean } | null) =>
      !m || m.isDeleted ? 'empty' : m.status === 'ABSENT' ? 'absent' : m.obtained;
    await writeAudit(session, {
      action: 'TEST_MARK_CORRECT',
      userId: user.id,
      entity: 'test',
      entityId: id,
      before: { studentId: input.studentId, value: value(before && before.toObject()) },
      after: { studentId: input.studentId, value: value(mark) },
      reason: input.reason,
    });
    return mark;
  });
}

/* ---------- Reading ---------- */

function mongoFilter(user: AuthUser, f: TestFiltersInput) {
  const date: Record<string, Date> = {};
  if (f.from) date.$gte = dateOnly(f.from);
  if (f.to) date.$lte = dateOnly(f.to);
  return {
    isDeleted: false,
    ...(isAdmin(user) ? f.teacherId && { teacherId: f.teacherId } : { teacherId: user.id }),
    ...(f.from || f.to ? { testDate: date } : {}),
    ...(f.type && { type: f.type }),
    ...(f.classId && { classId: f.classId }),
    // A section filter also shows whole-class tests of that class.
    ...(f.sectionId && { sectionId: { $in: [f.sectionId, null] } }),
    ...(f.subjectKey && { subjectKey: subjectKeyOf(f.subjectKey) }),
    ...(f.status && { status: f.status }),
  };
}

/** Admin: all; teacher: own. Each item also has entered, studentCount and average. */
export async function listTests(user: AuthUser, query: ListTestsQuery) {
  const filter = mongoFilter(user, query);
  const [items, total] = await Promise.all([
    Test.find(filter)
      .sort({ testDate: -1, createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    Test.countDocuments(filter),
  ]);
  const marks = await TestMark.find({
    testId: { $in: items.map((t) => t._id) },
    isDeleted: false,
  }).lean();
  const counts = new Map<string, number>();
  for (const row of await Student.aggregate<{ _id: string; n: number }>([
    { $match: { status: 'ACTIVE', 'current.classId': { $in: items.map((t) => t.classId) } } },
    { $group: { _id: '$current.sectionId', n: { $sum: 1 } } },
  ])) {
    counts.set(row._id, row.n);
  }
  const classSections = new Map(
    (
      await SchoolClass.find({ _id: { $in: items.map((t) => t.classId) } }, { sections: 1 }).lean()
    ).map((c) => [c._id, c.sections.map((s) => s._id)]),
  );
  return {
    items: items.map((t) => {
      const own = marks.filter((m) => m.testId === t._id);
      const sections = t.sectionId ? [t.sectionId] : (classSections.get(t.classId) ?? []);
      const summary = summarizeTest(t.totalMarks, own);
      return {
        ...t.toJSON(),
        entered: own.length,
        studentCount: Math.max(
          own.length,
          sections.reduce((n, s) => n + (counts.get(s) ?? 0), 0),
        ),
        average: summary.average,
      };
    }),
    page: query.page,
    limit: query.limit,
    total,
  };
}

/** The test, its marks, its summary and the students still without marks. */
export async function getTest(user: AuthUser, id: string) {
  const test = await findTest(user, id);
  const marks = await liveMarks(id);
  const done = new Set(marks.map((m) => m.studentId));
  const waiting = test.status === 'SUBMITTED' ? [] : await requiredStudentIds(test);
  return {
    test,
    marks,
    summary: summarizeTest(test.totalMarks, marks.map(markInfo)),
    missing: waiting.filter((s) => !done.has(s)).length,
  };
}

/** Subject names already used, one per subjectKey (the latest spelling), for suggestions. */
export async function listSubjects() {
  const rows = await Test.aggregate<{ _id: string; name: string; n: number }>([
    { $match: { isDeleted: false } },
    { $sort: { createdAt: 1 } },
    { $group: { _id: '$subjectKey', name: { $last: '$subjectName' }, n: { $sum: 1 } } },
    { $sort: { n: -1, _id: 1 } },
  ]);
  return rows.map((r) => ({ subjectKey: r._id, subjectName: r.name, tests: r.n }));
}

/* ---------- Reports (Admin; submitted tests only, the engine does the numbers) ---------- */

async function testsAndMarks(user: AuthUser, f: TestFiltersInput) {
  const tests = await Test.find(mongoFilter(user, f)).sort({ testDate: 1 });
  const marks = await TestMark.find({
    testId: { $in: tests.map((t) => t._id) },
    isDeleted: false,
  });
  return { tests: tests.map(asInfo), marks: marks.map(markInfo), docs: tests };
}

export async function overviewReport(user: AuthUser, f: TestFiltersInput) {
  const { tests, marks, docs } = await testsAndMarks(user, f);
  return { ...testsOverview(tests, marks), tests: docs.map((t) => t.toJSON()).reverse() };
}

export async function classTestReport(user: AuthUser, f: TestFiltersInput & { classId: string }) {
  const { tests, marks } = await testsAndMarks(user, f);
  const names = await sectionNames(f.classId);
  const students = await Student.find(
    activeIn({ classId: f.classId, sectionId: f.sectionId ?? null }),
    { fullName: 1, current: 1 },
  ).lean();
  return classReport(
    tests,
    marks,
    students.map((s) => ({
      studentId: s._id,
      studentName: s.fullName,
      rollNo: s.current.rollNo ?? null,
      sectionName: names.get(s.current.sectionId) ?? '',
    })),
  );
}

export async function studentTestReport(user: AuthUser, studentId: string, f: TestFiltersInput) {
  const student = await Student.findById(studentId, { fullName: 1 }).lean();
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  const marks = await TestMark.find({ studentId, isDeleted: false });
  const tests = await Test.find({
    ...mongoFilter(user, f),
    _id: { $in: marks.map((m) => m.testId) },
  });
  return {
    student: { _id: student._id, fullName: student.fullName },
    ...studentReport(tests.map(asInfo), marks.map(markInfo)),
  };
}

/** For the parent's page (ownership is checked there): submitted tests of every teacher. */
export async function childTestReport(studentId: string) {
  const marks = await TestMark.find({ studentId, isDeleted: false });
  const tests = await Test.find({
    _id: { $in: marks.map((m) => m.testId) },
    status: 'SUBMITTED',
    isDeleted: false,
  });
  return studentReport(tests.map(asInfo), marks.map(markInfo));
}

export async function teacherTestReport(user: AuthUser, f: TestFiltersInput) {
  const { tests } = await testsAndMarks(user, { ...f, status: undefined });
  const teachers = await User.find({ role: 'TEACHER', isActive: true }, { fullName: 1 }).lean();
  // A teacher who left but still has tests in the range keeps their row.
  const known = new Set(teachers.map((t) => t._id));
  const others = tests
    .filter((t) => !known.has(t.teacherId))
    .map((t) => ({ _id: t.teacherId, fullName: t.teacherName ?? '' }));
  const unique = [...new Map([...teachers, ...others].map((t) => [t._id, t])).values()];
  return teacherReport(unique, tests);
}
