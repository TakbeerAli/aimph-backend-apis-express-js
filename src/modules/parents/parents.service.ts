import { randomInt } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { seal, unseal } from '../../common/secretBox.js';
import { parsePhone, phoneDigits } from '../../common/utils/phone.js';
import { withTransaction } from '../../db/transaction.js';
import { studentMonth, type StudentMonth } from '../attendance/attendance.reports.js';
import { hashPassword } from '../auth/password.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Payment } from '../payments/payments.model.js';
import { Exam, ExamResult, type ExamResultAttrs } from '../results/results.models.js';
import { childTestReport } from '../tests/tests.service.js';
import { Student, type StudentAttrs } from '../students/students.model.js';
import { User, type UserDoc } from '../users/users.model.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { getLogo, getSettings } from '../settings/settings.service.js';
import { OPEN_BALANCE, Voucher } from '../vouchers/vouchers.model.js';
import { withCurrentDues } from '../vouchers/vouchers.service.js';

/*
 * Parent logins: one per family. The username is the guardian's phone number in digits
 * (923451112233), so brothers and sisters with the same number share a login. The Admin
 * creates it from the student's profile and hands the password to the parent. That password
 * is kept encrypted so the Admin can look it up again, until the parent chooses their own.
 */

/* ---------- Admin: create / link / reset ---------- */

export interface ParentAccountStatus {
  /** The login this student is linked to, if any. */
  username: string | null;
  /** The login the guardian's phone would use (null if the phone is not a valid number). */
  expectedUsername: string | null;
  fullName: string | null;
  /** Names of the other children on the same login. */
  siblings: string[];
  lastLoginAt: Date | null;
}

export interface ParentAccountResult extends ParentAccountStatus {
  /** Only when a login was created or its password reset, to hand to the parent. */
  password: string | null;
  created: boolean;
}

const usernameFor = (phone: string): string | null => {
  const parsed = parsePhone(phone);
  return parsed ? phoneDigits(parsed.number) : null;
};

/** 8 easy-to-read characters, e.g. "kmrv4821" (no l, o, 0 or 1). */
function readablePassword(): string {
  const letters = 'abcdefghjkmnpqrstuvwxyz';
  const pick = (chars: string, n: number) =>
    Array.from({ length: n }, () => chars[randomInt(chars.length)]).join('');
  return pick(letters, 4) + pick('23456789', 4);
}

/** Parent device codes are "P" + 4 characters; they never appear on receipts. */
const parentDeviceCode = (): string => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'P' + Array.from({ length: 4 }, () => chars[randomInt(chars.length)]).join('');
};

async function studentOrThrow(id: string, session?: ClientSession) {
  const student = await Student.findById(id, { fullName: 1, guardian: 1 }).session(session ?? null);
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  return student;
}

async function statusFrom(
  studentId: string,
  phone: string,
  login: UserDoc | null,
): Promise<ParentAccountStatus> {
  const siblings = login
    ? await Student.find(
        { _id: { $in: login.studentIds.filter((id) => id !== studentId) } },
        { fullName: 1 },
      ).lean()
    : [];
  return {
    username: login?.username ?? null,
    expectedUsername: usernameFor(phone),
    fullName: login?.fullName ?? null,
    siblings: siblings.map((s) => s.fullName),
    lastLoginAt: login?.lastLoginAt ?? null,
  };
}

export async function parentAccountStatus(studentId: string): Promise<ParentAccountStatus> {
  const student = await studentOrThrow(studentId);
  const login = await User.findOne({ role: 'PARENT', studentIds: studentId });
  return statusFrom(studentId, student.guardian.phone, login);
}

export interface PortalPassword {
  username: string;
  /** null: made before passwords were kept, or the parent chose their own. */
  password: string | null;
}

/** The password the school gave for this student's portal login. Every look is recorded. */
export async function portalPassword(admin: AuthUser, studentId: string): Promise<PortalPassword> {
  const login = await User.findOne({ role: 'PARENT', studentIds: studentId }).select(
    '+portalPassword',
  );
  if (!login) throw new AppError('NOT_FOUND', 'This student has no portal login yet.');
  const password = login.portalPassword ? unseal(login.portalPassword) : null;
  await writeAudit(null, {
    action: 'PORTAL_PASSWORD_VIEW',
    userId: admin.id,
    deviceCode: admin.deviceCode,
    entity: 'user',
    entityId: login._id,
    after: { studentId, shown: password !== null },
  });
  return { username: login.username, password };
}

/**
 * Links the student to the family login for the guardian's phone, creating it if needed.
 * A new login (or `reset`) gets a fresh password, returned once. Linking a brother or sister
 * to an existing login keeps its password, so the parent's phone stays signed in.
 */
export async function setUpParentAccount(
  admin: AuthUser,
  studentId: string,
  options: { reset?: boolean } = {},
): Promise<ParentAccountResult> {
  const password = readablePassword();
  const passwordHash = await hashPassword(password);

  for (let attempt = 0; ; attempt++) {
    try {
      return await withTransaction((session) =>
        linkInTransaction(admin, studentId, options, { password, passwordHash }, session),
      );
    } catch (error) {
      // Two parents' random device codes collided: try again with a new one.
      const duplicateCode =
        (error as { code?: number }).code === 11000 &&
        String((error as Error).message).includes('deviceCode');
      if (!duplicateCode || attempt >= 4) throw error;
    }
  }
}

async function linkInTransaction(
  admin: AuthUser,
  studentId: string,
  options: { reset?: boolean },
  secret: { password: string; passwordHash: string },
  session: ClientSession,
): Promise<ParentAccountResult> {
  const student = await studentOrThrow(studentId, session);
  const username = usernameFor(student.guardian.phone);
  if (!username) {
    throw new AppError(
      'VALIDATION_ERROR',
      "The guardian's phone number is not valid. Edit the student and enter a correct number first.",
    );
  }

  let login = await User.findOne({ username }).session(session);
  if (login && login.role !== 'PARENT') {
    throw new AppError('CONFLICT', 'This phone number is already used by a staff login.');
  }

  // A student belongs to one family login: leave any other (e.g. after the phone changed).
  // (One by one: synced models do not allow bulk updates.)
  const previous = await User.find({
    role: 'PARENT',
    studentIds: studentId,
    username: { $ne: username },
  }).session(session);
  for (const old of previous) {
    old.studentIds = old.studentIds.filter((id) => id !== studentId);
    await old.save({ session });
  }

  const created = !login;
  const giveNewPassword = created || options.reset === true;
  const fullName = student.guardian.guardianName ?? student.guardian.fatherName;
  if (!login) {
    const [made] = await User.create(
      [
        {
          fullName,
          username,
          passwordHash: secret.passwordHash,
          role: 'PARENT',
          deviceCode: parentDeviceCode(),
          phone: student.guardian.phone,
          studentIds: [studentId],
          portalPassword: seal(secret.password),
        },
      ],
      { session },
    );
    if (!made) throw new Error('Parent login was not created');
    login = made;
  } else {
    if (!login.studentIds.includes(studentId)) login.studentIds.push(studentId);
    if (!login.isActive) login.isActive = true;
    if (giveNewPassword) {
      login.passwordHash = secret.passwordHash;
      login.portalPassword = seal(secret.password);
      login.mustChangePassword = false;
      // Signs out every phone on this login: the old password no longer works.
      login.sessionHashes = [];
      login.refreshTokenHash = null;
    }
    await login.save({ session });
  }

  await writeAudit(session, {
    action: created ? 'PARENT_ACCOUNT_CREATE' : 'PARENT_ACCOUNT_LINK',
    userId: admin.id,
    deviceCode: admin.deviceCode,
    entity: 'user',
    entityId: login._id,
    after: { username, studentId, passwordReset: giveNewPassword && !created },
  });

  return {
    ...(await statusFrom(studentId, student.guardian.phone, login)),
    password: giveNewPassword ? secret.password : null,
    created,
  };
}

/* ---------- Parent: their children ---------- */

export interface ChildSummary {
  _id: string;
  fullName: string;
  admissionNo: number;
  photoUrl: string | null;
  status: StudentAttrs['status'];
  className: string;
  sectionName: string;
  rollNo: number | null;
  /** Still to pay on all open vouchers. */
  dues: number;
}

function assertOwnChild(user: AuthUser, studentId: string): void {
  if (!user.studentIds.includes(studentId)) {
    throw new AppError('NOT_FOUND', 'Student not found.');
  }
}

export async function listChildren(user: AuthUser): Promise<ChildSummary[]> {
  const students = await Student.find(
    { _id: { $in: user.studentIds } },
    { fullName: 1, admissionNo: 1, photoUrl: 1, status: 1, current: 1 },
  )
    .sort({ fullName: 1 })
    .lean();
  const [classes, dues] = await Promise.all([
    SchoolClass.find(
      { _id: { $in: [...new Set(students.map((s) => s.current.classId))] } },
      { name: 1, sections: 1 },
    ).lean(),
    Voucher.aggregate<{ _id: string; amount: number }>([
      { $match: { ...OPEN_BALANCE, studentId: { $in: students.map((s) => s._id) } } },
      { $group: { _id: '$studentId', amount: { $sum: '$balance' } } },
    ]),
  ]);
  const classById = new Map(classes.map((c) => [c._id, c]));
  const duesById = new Map(dues.map((d) => [d._id, d.amount]));
  return students.map((s) => {
    const schoolClass = classById.get(s.current.classId);
    return {
      _id: s._id,
      fullName: s.fullName,
      admissionNo: s.admissionNo,
      photoUrl: s.photoUrl ?? null,
      status: s.status,
      className: schoolClass?.name ?? '',
      sectionName: schoolClass?.sections.find((sec) => sec._id === s.current.sectionId)?.name ?? '',
      rollNo: s.current.rollNo ?? null,
      dues: duesById.get(s._id) ?? 0,
    };
  });
}

/** One child with the details the school keeps, for the child's own page. */
export async function childProfile(user: AuthUser, studentId: string) {
  assertOwnChild(user, studentId);
  const [summary] = await listChildren({ ...user, studentIds: [studentId] });
  const student = await Student.findById(studentId, {
    dateOfBirth: 1,
    gender: 1,
    admissionDate: 1,
    address: 1,
    guardian: 1,
  }).lean();
  if (!summary || !student) throw new AppError('NOT_FOUND', 'Student not found.');
  return {
    ...summary,
    fatherName: student.guardian.fatherName,
    phone: student.guardian.phone,
    dateOfBirth: student.dateOfBirth ?? null,
    gender: student.gender ?? null,
    admissionDate: student.admissionDate ?? null,
    address: student.address ?? '',
  };
}

/** Everything needed to print one of the child's vouchers, as the school office prints it. */
export async function childVoucher(user: AuthUser, studentId: string, voucherId: string) {
  assertOwnChild(user, studentId);
  const voucher = await Voucher.findOne({
    _id: voucherId,
    studentId,
    status: { $ne: 'CANCELLED' },
  });
  if (!voucher) throw new AppError('NOT_FOUND', 'Voucher not found.');
  const [student, schoolClass, session, settings, logo, current] = await Promise.all([
    Student.findById(studentId, { admissionNo: 1, fullName: 1, guardian: 1, current: 1 }).lean(),
    SchoolClass.findById(voucher.classId, { name: 1, sections: 1 }).lean(),
    AcademicSession.findById(voucher.sessionId, { name: 1 }).lean(),
    getSettings(),
    getLogo(),
    withCurrentDues(voucher),
  ]);
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  const section = schoolClass?.sections.find((s) => s._id === voucher.sectionId)?.name;
  return {
    // Only what is printed: who added a fine or waived an amount stays in the school.
    voucher: {
      _id: current._id,
      voucherNo: current.voucherNo,
      type: current.type,
      feeMonth: current.feeMonth,
      issueDate: current.issueDate,
      dueDate: current.dueDate,
      lines: current.lines.map((l) => ({
        _id: l._id,
        code: l.code,
        label: l.label,
        amount: l.amount,
      })),
      totalAmount: current.totalAmount,
      paidAmount: current.paidAmount,
      waivedAmount: current.waivedAmount,
      balance: current.balance,
      status: current.status,
      previousDues: current.previousDues,
    },
    student: {
      _id: student._id,
      admissionNo: student.admissionNo,
      fullName: student.fullName,
      guardian: { fatherName: student.guardian.fatherName },
      current: { rollNo: student.current.rollNo ?? null },
    },
    className: [schoolClass?.name, section].filter(Boolean).join('-'),
    sessionName: session?.name ?? '',
    school: {
      schoolName: settings.schoolName,
      address: settings.address,
      phone: settings.phone,
      bank: settings.bank,
      logo: logo.dataUri,
    },
  };
}

export interface ChildFees {
  dues: number;
  vouchers: {
    _id: string;
    voucherNo: string;
    feeMonth: string;
    dueDate: Date;
    lines: { label: string; amount: number }[];
    totalAmount: number;
    paidAmount: number;
    waivedAmount: number;
    balance: number;
    status: string;
  }[];
  payments: {
    _id: string;
    receiptNo: string;
    amount: number;
    method: string;
    paidAt: Date;
    months: string[];
  }[];
}

/** Vouchers (not cancelled) and receipts (not reversed), newest first. */
export async function childFees(user: AuthUser, studentId: string): Promise<ChildFees> {
  assertOwnChild(user, studentId);
  const [vouchers, payments] = await Promise.all([
    Voucher.find({ studentId, status: { $ne: 'CANCELLED' } })
      .sort({ feeMonth: -1, createdAt: -1 })
      .lean(),
    Payment.find({ studentId, status: { $ne: 'REVERSED' } })
      .sort({ paidAt: -1 })
      .lean(),
  ]);
  return {
    dues: vouchers.reduce((n, v) => n + v.balance, 0),
    vouchers: vouchers.map((v) => ({
      _id: v._id,
      voucherNo: v.voucherNo,
      feeMonth: v.feeMonth,
      dueDate: v.dueDate,
      lines: v.lines.map((l) => ({ label: l.label, amount: l.amount })),
      totalAmount: v.totalAmount,
      paidAmount: v.paidAmount,
      waivedAmount: v.waivedAmount,
      balance: v.balance,
      status: v.status,
    })),
    payments: payments.map((p) => ({
      _id: p._id,
      receiptNo: p.receiptNo,
      amount: p.amount,
      method: p.method,
      paidAt: p.paidAt,
      months: [...new Set(p.allocations.map((a) => a.feeMonth))],
    })),
  };
}

export async function childAttendance(
  user: AuthUser,
  studentId: string,
  month: string,
): Promise<StudentMonth> {
  assertOwnChild(user, studentId);
  // The section check inside only limits teachers; ownership was checked above.
  return studentMonth(user, studentId, month);
}

/* ---------- Parent: tests and results ---------- */

/** The child's marks in submitted class tests, by subject (never another child's). */
export async function childTests(user: AuthUser, studentId: string) {
  assertOwnChild(user, studentId);
  return childTestReport(studentId);
}

const PUBLISHED = { status: 'PUBLISHED', isDeleted: false } as const;

/** The position is for parents only when the school prints it on the card. */
const forParent = (result: ExamResultAttrs, showPosition: boolean) => ({
  ...result,
  complete: true,
  ...(!showPosition && { classPosition: null, sectionPosition: null }),
});

/** Published exam results of the child, newest first. */
export async function childResults(user: AuthUser, studentId: string) {
  assertOwnChild(user, studentId);
  const [results, settings] = await Promise.all([
    ExamResult.find({ studentId }).lean(),
    getSettings(),
  ]);
  const exams = await Exam.find(
    { _id: { $in: results.map((r) => r.examId) }, ...PUBLISHED },
    { name: 1, type: 1, startDate: 1, endDate: 1, publishedAt: 1 },
  )
    .sort({ startDate: -1 })
    .lean();
  const byExam = new Map(results.map((r) => [r.examId, r]));
  return exams.map((exam) => ({
    exam,
    result: forParent(byExam.get(exam._id)!, settings.results.card.showPosition),
  }));
}

/** Everything needed to show and print the child's result card as the school prints it. */
export async function childResultCard(user: AuthUser, studentId: string, examId: string) {
  assertOwnChild(user, studentId);
  const [exam, result] = await Promise.all([
    Exam.findOne({ _id: examId, ...PUBLISHED }).lean(),
    ExamResult.findOne({ examId, studentId }).lean(),
  ]);
  if (!exam || !result) throw new AppError('NOT_FOUND', 'Result not found.');
  const [student, session, settings, logo] = await Promise.all([
    Student.findById(studentId, { photoUrl: 1 }).lean(),
    AcademicSession.findById(exam.sessionId, { name: 1 }).lean(),
    getSettings(),
    getLogo(),
  ]);
  const plain = settings.toObject();
  return {
    exam: {
      _id: exam._id,
      sessionId: exam.sessionId,
      name: exam.name,
      type: exam.type,
      classIds: [result.classId],
      startDate: exam.startDate,
      endDate: exam.endDate,
      status: exam.status,
      subjectsSnapshot: exam.subjectsSnapshot.filter((c) => c.classId === result.classId),
      gradeScaleSnapshot: exam.gradeScaleSnapshot,
      ruleSnapshot: exam.ruleSnapshot,
      headerSnapshot: exam.headerSnapshot,
      publishedAt: exam.publishedAt,
    },
    result: forParent(result, plain.results.card.showPosition),
    photoUrl: student?.photoUrl ?? null,
    sessionName: session?.name ?? '',
    settings: plain.results,
    schoolName: plain.schoolName,
    logo: logo.dataUri,
  };
}
