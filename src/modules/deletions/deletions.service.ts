import type { ClientSession, Model } from 'mongoose';
import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { newId } from '../../common/utils/ids.js';
import { insertManySynced } from '../../db/syncPlugin.js';
import { withTransaction } from '../../db/transaction.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { countEntries } from '../attendance/attendance.rules.js';
import { CalendarEvent } from '../calendar/calendar.model.js';
import { Certificate } from '../certificates/certificates.model.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Complaint } from '../complaints/complaints.model.js';
import { FeeStructure } from '../fee-structures/fee-structures.model.js';
import { PushDevice } from '../notifications/devices.model.js';
import { Payment } from '../payments/payments.model.js';
import {
  ClassSubject,
  Exam,
  ExamResult,
  ExamStudentNote,
  Mark,
  Subject,
} from '../results/results.models.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { Student } from '../students/students.model.js';
import { Test, TestMark } from '../tests/tests.models.js';
import { User, type UserDoc } from '../users/users.model.js';
import { unassignSection } from '../users/users.service.js';
import { Visitor } from '../visitors/visitors.model.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { DeletedRecord } from './deletions.model.js';

/*
 * What only the Super Admin can delete. Two ways, so old records never lose their names:
 *
 * - removed: nothing else needs the record. It leaves its collection, a copy is kept in
 *   deleted_records, and phones drop theirs at the next sync.
 * - kept, but marked isDeleted: receipts, results or attendance still name it (a teacher, a
 *   class with old students). It leaves every list and can no longer be used.
 *
 * Money is never deleted: a receipt is reversed and a voucher cancelled in Finance.
 */

export interface DeleteResult {
  deleted: true;
  /** true: old records still name it, so it was marked as deleted instead of removed. */
  kept: boolean;
}
const REMOVED: DeleteResult = { deleted: true, kept: false };
const KEPT: DeleteResult = { deleted: true, kept: true };

type AnyModel = Model<{ _id: string }>;

/** Removes the documents, keeping a copy and telling the phones. */
async function remove(
  session: ClientSession,
  actor: AuthUser,
  model: unknown,
  filter: Record<string, unknown>,
): Promise<number> {
  const source = model as AnyModel;
  const docs = await source.find(filter).session(session).lean();
  if (docs.length === 0) return 0;
  await insertManySynced(
    DeletedRecord,
    docs.map((doc) => ({
      _id: newId(),
      entity: source.collection.name,
      recordId: doc._id,
      data: doc,
      createdBy: actor.id,
    })),
    session,
  );
  await source.deleteMany({ _id: { $in: docs.map((d) => d._id) } }).session(session);
  return docs.length;
}

/* ---------- Accounts: teachers, Admins, portal logins ---------- */

/**
 * The account stops working at once on every phone and its username is free again. The name
 * stays, because receipts, attendance and tests say who made them; the phone code stays too,
 * so no receipt number is ever used twice.
 */
async function closeAccount(session: ClientSession, actor: AuthUser, user: UserDoc) {
  const before = {
    fullName: user.fullName,
    username: user.username,
    role: user.role,
    deviceCode: user.deviceCode,
    assignedSectionIds: [...user.assignedSectionIds],
    studentIds: [...user.studentIds],
  };
  user.set({
    isDeleted: true,
    isActive: false,
    username: `x${newId().replace(/-/g, '')}`.slice(0, 30),
    assignedSectionIds: [],
    permissions: [],
    studentIds: [],
    portalPassword: null,
    refreshTokenHash: null,
    sessionHashes: [],
  });
  await user.save({ session });
  await PushDevice.deleteMany({ userId: user._id }, { session });
  await writeAudit(session, {
    action: 'USER_DELETE',
    userId: actor.id,
    entity: 'user',
    entityId: user._id,
    before,
  });
}

export function deleteUser(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const user = await User.findOne({ _id: id, isDeleted: { $ne: true } }).session(session);
    if (!user) throw new AppError('NOT_FOUND', 'User not found.');
    if (user.isSuperAdmin || user._id === actor.id) {
      throw new AppError('FORBIDDEN', 'A Super Admin cannot be deleted from the app.');
    }
    await closeAccount(session, actor, user);
    return KEPT;
  });
}

/** The family's portal login of this student (brothers and sisters share it). */
export function deleteParentLogin(actor: AuthUser, studentId: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const login = await User.findOne({ role: 'PARENT', studentIds: studentId }).session(session);
    if (!login) throw new AppError('NOT_FOUND', 'This student has no portal login.');
    await closeAccount(session, actor, login);
    return KEPT;
  });
}

/* ---------- Classes ---------- */

export function deleteClass(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const cls = await SchoolClass.findOne({ _id: id, isDeleted: { $ne: true } }).session(session);
    if (!cls) throw new AppError('NOT_FOUND', 'Class not found.');
    const active = await Student.countDocuments({
      status: 'ACTIVE',
      'current.classId': id,
    }).session(session);
    if (active > 0) {
      throw new AppError(
        'CONFLICT',
        `${cls.name} still has ${active} active ${active === 1 ? 'student' : 'students'}. Move or withdraw them first.`,
      );
    }

    for (const section of cls.sections) await unassignSection(section._id, session);
    // The class below now promotes into the class above.
    for (const below of await SchoolClass.find({ nextClassId: id }).session(session)) {
      below.nextClassId = cls.nextClassId;
      await below.save({ session });
    }
    for (const user of await User.find({ 'permissions.classIds': id }).session(session)) {
      user.permissions = user.permissions
        .map((g) => ({
          key: g.key,
          allClasses: g.allClasses,
          classIds: g.classIds.filter((c) => c !== id),
        }))
        // A role that was only for this class ends; one without classes stays as it is.
        .filter((g, i) => g.classIds.length > 0 || user.permissions[i]!.classIds.length === 0);
      await user.save({ session });
    }
    for (const subject of await ClassSubject.find({ classId: id, isDeleted: false }).session(
      session,
    )) {
      subject.isDeleted = true;
      await subject.save({ session });
    }
    // Draft exams go on without this class.
    for (const exam of await Exam.find({
      classIds: id,
      status: 'DRAFT',
      isDeleted: false,
    }).session(session)) {
      exam.classIds = exam.classIds.filter((c) => c !== id);
      if (exam.classIds.length === 0) exam.isDeleted = true;
      await exam.save({ session });
    }

    const used = (
      await Promise.all([
        Student.exists({
          $or: [
            { 'current.classId': id },
            { 'classHistory.classId': id },
            { admissionClassId: id },
          ],
        }).session(session),
        Voucher.exists({ classId: id }).session(session),
        AttendanceSheet.exists({ classId: id }).session(session),
        Exam.exists({ classIds: id }).session(session),
        Test.exists({ classId: id }).session(session),
        Complaint.exists({ classId: id }).session(session),
      ])
    ).some(Boolean);

    const before = { name: cls.name, sections: cls.sections.map((s) => s.name) };
    if (used) {
      cls.isActive = false;
      cls.isDeleted = true;
      for (const section of cls.sections) {
        section.isActive = false;
        section.isDeleted = true;
      }
      await cls.save({ session });
    } else {
      await remove(session, actor, FeeStructure, { classId: id });
      await remove(session, actor, SchoolClass, { _id: id });
    }
    await writeAudit(session, {
      action: 'CLASS_DELETE',
      userId: actor.id,
      entity: 'class',
      entityId: id,
      before,
      reason: used ? 'Kept for old records' : 'Removed (never used)',
    });
    return used ? KEPT : REMOVED;
  });
}

/* ---------- Students ---------- */

/**
 * For a student entered by mistake: the student and everything about them goes. One the
 * school took money from or gave a certificate to stays; they are marked as left instead.
 */
export function deleteStudent(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const student = await Student.findById(id).session(session);
    if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
    if (await Payment.exists({ studentId: id }).session(session)) {
      throw new AppError(
        'CONFLICT',
        `${student.fullName} has fee receipts, so the accounts need this record. Use Withdraw instead.`,
      );
    }
    if (await Certificate.exists({ studentId: id }).session(session)) {
      throw new AppError(
        'CONFLICT',
        `${student.fullName} has a certificate from the school, so this record must stay. Use Withdraw instead.`,
      );
    }

    const removed: Record<string, number> = {};
    for (const [name, model] of [
      ['vouchers', Voucher],
      ['marks', Mark],
      ['examNotes', ExamStudentNote],
      ['results', ExamResult],
      ['testMarks', TestMark],
      ['complaints', Complaint],
    ] as const) {
      removed[name] = await remove(session, actor, model, { studentId: id });
    }

    const sheets = await AttendanceSheet.find({
      $or: [{ 'entries.studentId': id }, { 'conflicts.entries.studentId': id }],
    }).session(session);
    const attendance = sheets.flatMap((sheet) =>
      sheet.entries
        .filter((e) => e.studentId === id)
        .map((e) => ({ date: sheet.date, status: e.status })),
    );
    for (const sheet of sheets) {
      const plain = sheet.toObject();
      const others = plain.entries.filter((e) => e.studentId !== id);
      if (others.length === 0) {
        await remove(session, actor, AttendanceSheet, { _id: sheet._id });
        continue;
      }
      sheet.set({
        entries: others,
        counts: countEntries(others),
        conflicts: plain.conflicts.map((c) => ({
          ...c,
          entries: c.entries.filter((e) => e.studentId !== id),
        })),
      });
      await sheet.save({ session });
    }

    await Visitor.updateMany({ studentId: id }, { $set: { studentId: null } }, { session });
    for (const login of await User.find({ role: 'PARENT', studentIds: id }).session(session)) {
      const siblings = login.studentIds.filter((s) => s !== id);
      if (siblings.length === 0) {
        await closeAccount(session, actor, login);
      } else {
        login.studentIds = siblings;
        await login.save({ session });
      }
    }
    await remove(session, actor, Student, { _id: id });

    await writeAudit(session, {
      action: 'STUDENT_DELETE',
      userId: actor.id,
      entity: 'student',
      entityId: id,
      before: {
        fullName: student.fullName,
        admissionNo: student.admissionNo,
        attendance,
        removed,
      },
    });
    return REMOVED;
  });
}

/* ---------- Sessions, subjects, complaints ---------- */

/** Only a session nobody has used, e.g. one made by mistake. */
export function deleteSession(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const found = await AcademicSession.findById(id).session(session);
    if (!found) throw new AppError('NOT_FOUND', 'Session not found.');
    if (found.isCurrent) {
      throw new AppError('CONFLICT', 'The current session cannot be deleted.');
    }
    const used = (
      await Promise.all([
        Student.exists({
          $or: [{ 'current.sessionId': id }, { 'classHistory.sessionId': id }],
        }).session(session),
        Voucher.exists({ sessionId: id }).session(session),
        AttendanceSheet.exists({ sessionId: id }).session(session),
        Exam.exists({ sessionId: id, isDeleted: false }).session(session),
        Test.exists({ sessionId: id, isDeleted: false }).session(session),
      ])
    ).some(Boolean);
    if (used) {
      throw new AppError(
        'CONFLICT',
        `Session ${found.name} has students, vouchers, attendance or results, so it cannot be deleted.`,
      );
    }
    await remove(session, actor, FeeStructure, { sessionId: id });
    await remove(session, actor, ClassSubject, { sessionId: id });
    await remove(session, actor, CalendarEvent, { sessionId: id });
    await remove(session, actor, AcademicSession, { _id: id });
    await writeAudit(session, {
      action: 'SESSION_DELETE',
      userId: actor.id,
      entity: 'academic_session',
      entityId: id,
      before: { name: found.name },
    });
    return REMOVED;
  });
}

/** Out of the subject list and of every class. Exams already opened keep their own copy. */
export function deleteSubject(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const subject = await Subject.findOne({ _id: id, isDeleted: { $ne: true } }).session(session);
    if (!subject) throw new AppError('NOT_FOUND', 'Subject not found.');
    for (const row of await ClassSubject.find({ subjectId: id, isDeleted: false }).session(
      session,
    )) {
      row.isDeleted = true;
      await row.save({ session });
    }
    subject.active = false;
    subject.isDeleted = true;
    await subject.save({ session });
    await writeAudit(session, {
      action: 'SUBJECT_DELETE',
      userId: actor.id,
      entity: 'subject',
      entityId: id,
      before: { name: subject.name },
    });
    return KEPT;
  });
}

export function deleteComplaint(actor: AuthUser, id: string): Promise<DeleteResult> {
  return withTransaction(async (session) => {
    const complaint = await Complaint.findById(id).session(session);
    if (!complaint) throw new AppError('NOT_FOUND', 'Complaint not found.');
    await remove(session, actor, Complaint, { _id: id });
    await writeAudit(session, {
      action: 'COMPLAINT_DELETE',
      userId: actor.id,
      entity: 'complaint',
      entityId: id,
      before: { subject: complaint.subject, status: complaint.status },
    });
    return REMOVED;
  });
}
