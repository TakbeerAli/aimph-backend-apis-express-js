import type { ClientSession } from 'mongoose';
import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { dateOnly, today, toYmd } from '../../common/utils/dates.js';
import { formatPkr } from '../../common/utils/money.js';
import { withTransaction } from '../../db/transaction.js';
import { SchoolClass, type ClassDoc } from '../classes/classes.model.js';
import { requireActivePlacement } from '../classes/classes.service.js';
import { Certificate } from '../certificates/certificates.model.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { requireCurrentSession } from '../sessions/sessions.service.js';
import { createAdmissionVoucher } from '../vouchers/vouchers.generate.js';
import { recalcVoucher } from '../vouchers/voucher.calc.js';
import { OPEN_BALANCE, Voucher, type VoucherDoc } from '../vouchers/vouchers.model.js';
import { Student, type StudentDoc } from './students.model.js';
import type { PromoteInput, RejoinInput, WithdrawInput } from './students.schemas.js';
import { applyDetails, assertVersion } from './students.service.js';

/**
 * Section 8.8. Open dues (any session) are COLLECTED (must already be 0), KEPT_AS_DUES
 * (still collectable later) or WAIVED (each open voucher waived in the same transaction).
 * A withdrawn student gets no more vouchers; history is kept.
 */
export async function withdrawStudent(
  user: AuthUser,
  id: string,
  input: WithdrawInput,
): Promise<WithdrawResult> {
  return withTransaction(async (session) => {
    const student = await Student.findById(id).session(session);
    if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
    return withdrawInTransaction(session, user, student, input);
  });
}

export interface WithdrawResult {
  student: StudentDoc;
  duesAtWithdrawal: number;
  waivedVouchers: number;
}

/**
 * The withdrawal itself, inside the caller's transaction (also used when a Leaving Certificate
 * is issued). `student` must have been loaded with the same session.
 */
export async function withdrawInTransaction(
  session: ClientSession,
  user: AuthUser,
  student: StudentDoc,
  input: WithdrawInput,
): Promise<WithdrawResult> {
  if (student.status !== 'ACTIVE') {
    throw new AppError('STUDENT_NOT_ACTIVE', 'Only active students can be withdrawn.');
  }

  const openVouchers = await Voucher.find({ studentId: student._id, ...OPEN_BALANCE })
    .sort({ feeMonth: 1 })
    .session(session);
  const duesAtWithdrawal = openVouchers.reduce((sum, v) => sum + v.balance, 0);

  if (input.duesAction === 'COLLECTED' && duesAtWithdrawal > 0) {
    throw new AppError(
      'VALIDATION_ERROR',
      `${formatPkr(duesAtWithdrawal)} is still due. Collect the payment first, or keep or waive the dues.`,
      { duesAtWithdrawal },
    );
  }
  if (input.duesAction === 'WAIVED') {
    const reason = input.waiveReason ?? 'Waived at withdrawal';
    for (const voucher of openVouchers) {
      const amount = voucher.balance;
      voucher.waivers.push({ amount, reason, by: user.id, at: new Date() });
      recalcVoucher(voucher);
      await voucher.save({ session });
      await writeAudit(session, {
        action: 'DUES_WAIVE',
        userId: user.id,
        entity: 'voucher',
        entityId: voucher._id,
        before: { balance: amount },
        after: { waived: amount, balance: voucher.balance },
        reason,
      });
    }
  }

  const date = input.date ?? today();
  const entry = student.classHistory.findLast((h) => h.outcome === 'IN_PROGRESS');
  if (entry) {
    entry.outcome = 'WITHDRAWN';
    entry.endDate = date;
  }
  student.status = 'WITHDRAWN';
  student.withdrawal = {
    date,
    reason: input.reason,
    ...(input.reasonNote && { reasonNote: input.reasonNote }),
    duesAction: input.duesAction,
    duesAtWithdrawal,
    processedBy: user.id,
  };
  await student.save({ session });

  await writeAudit(session, {
    action: 'STUDENT_WITHDRAW',
    userId: user.id,
    entity: 'student',
    entityId: student._id,
    before: { status: 'ACTIVE' },
    after: { status: 'WITHDRAWN', duesAction: input.duesAction, duesAtWithdrawal },
    ...(input.waiveReason && { reason: input.waiveReason }),
  });
  return {
    student,
    duesAtWithdrawal,
    waivedVouchers: input.duesAction === 'WAIVED' ? openVouchers.length : 0,
  };
}

export interface RejoinResult {
  student: StudentDoc;
  /** This month's voucher, when fees were asked for and the month had none yet. */
  voucher: VoucherDoc | null;
  /** Leaving Certificates still valid from the time they left (the Admin may cancel them). */
  leavingCertificates: string[];
}

const DAY_MS = 86_400_000;

/**
 * A student who left or graduated is active again, in any class of the current session, with
 * their corrected details. The old class history stays and a new entry is added. Dues kept when
 * they left stay owed. Old register students must have every detail by now, because from here
 * on they are ordinary students.
 */
export async function rejoinStudent(
  user: AuthUser,
  id: string,
  input: RejoinInput,
): Promise<RejoinResult> {
  const { version, classId, sectionId, rollNo, date: given, fees, ...details } = input;
  return withTransaction(async (session) => {
    const student = await Student.findById(id).session(session);
    if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
    if (student.status === 'ACTIVE') {
      throw new AppError('CONFLICT', `${student.fullName} is already active.`);
    }
    assertVersion(student, version);
    const current = await requireCurrentSession(session);
    await requireActivePlacement(classId, sectionId, session);

    const before = {
      status: student.status,
      current: student.toObject().current,
      withdrawal: student.toObject().withdrawal,
      ...(student.fromRegister && { fromRegister: true }),
    };
    const wrong = (field: string, message: string) =>
      new AppError('VALIDATION_ERROR', message, { fields: { [field]: message } });

    const placement = {
      sessionId: current._id,
      classId,
      sectionId,
      ...(rollNo !== undefined && { rollNo }),
    };
    student.set('fromRegister', undefined);
    student.set('current', placement);
    await applyDetails(student, details, session);
    await student.validate();
    if (student.dateOfBirth >= student.admissionDate) {
      throw wrong('dateOfBirth', 'Date of birth must be before the admission date.');
    }

    const now = today();
    const date = given ?? now;
    if (date > now) throw wrong('date', 'The date cannot be in the future.');
    if (date < student.admissionDate) {
      throw wrong('date', 'The date is before the admission date.');
    }
    if (given && given < current.startDate) {
      throw wrong('date', `Session ${current.name} started on ${toYmd(current.startDate)}.`);
    }
    if (student.withdrawal && date < student.withdrawal.date) {
      throw wrong('date', `The student left on ${toYmd(student.withdrawal.date)}.`);
    }
    // No day belongs to two classes: the old entry ends the day before (it ends on the leaving
    // day, and a graduate's on the last day of the session).
    const last = student.classHistory.at(-1);
    if (last?.endDate && last.endDate >= date) {
      last.endDate = dateOnly(toYmd(new Date(date.getTime() - DAY_MS)));
    }

    student.classHistory.push({
      ...placement,
      entryType: 'REJOINED',
      outcome: 'IN_PROGRESS',
      startDate: date,
      endDate: null,
      sectionChanges: [],
    });
    student.status = 'ACTIVE';
    student.withdrawal = null;
    await student.save({ session });

    const voucher = fees
      ? await createAdmissionVoucher(user, student, current, session, fees)
      : null;
    const certificates = await Certificate.find(
      { studentId: student._id, type: 'SLC', status: 'ISSUED' },
      { certificateNo: 1 },
    )
      .session(session)
      .lean();

    await writeAudit(session, {
      action: 'STUDENT_REJOIN',
      userId: user.id,
      deviceCode: user.deviceCode,
      entity: 'student',
      entityId: student._id,
      before,
      after: {
        status: 'ACTIVE',
        current: placement,
        date: toYmd(date),
        details,
        voucherNo: voucher?.voucherNo ?? null,
        charged: voucher?.totalAmount ?? 0,
      },
    });
    return {
      student,
      voucher,
      leavingCertificates: certificates.map((c) => c.certificateNo),
    };
  });
}

export interface PromotionResult {
  promoted: number;
  graduated: number;
  retained: number;
  /** Students already moved to the new session (running it again changes nothing). */
  skipped: number;
}

/**
 * Section 8.9: moves a whole class (or one section) from one session to the next.
 * History entries are closed and new ones added; nothing is overwritten.
 */
export async function promoteClass(user: AuthUser, input: PromoteInput): Promise<PromotionResult> {
  return withTransaction(async (session) => {
    // One at a time: a transaction session cannot run operations in parallel.
    const from = await AcademicSession.findById(input.fromSessionId).session(session);
    const to = await AcademicSession.findById(input.toSessionId).session(session);
    const cls = await SchoolClass.findById(input.classId).session(session);
    if (!from || !to) throw new AppError('NOT_FOUND', 'Session not found.');
    if (!cls) throw new AppError('NOT_FOUND', 'Class not found.');
    if (to.startDate <= from.startDate) {
      throw new AppError('VALIDATION_ERROR', 'Students can only be promoted into a later session.');
    }
    if (input.sectionId && !cls.sections.id(input.sectionId)) {
      throw new AppError('VALIDATION_ERROR', `That section is not part of ${cls.name}.`);
    }

    // The last class (no next class) graduates; others need a section in the next class.
    let nextClass: ClassDoc | null = null;
    if (cls.nextClassId) {
      if (!input.toSectionId) {
        throw new AppError('VALIDATION_ERROR', 'Choose the section in the next class.');
      }
      nextClass = (await requireActivePlacement(cls.nextClassId, input.toSectionId, session)).cls;
    }

    const students = await Student.find({
      status: 'ACTIVE',
      'current.sessionId': from._id,
      'current.classId': cls._id,
      ...(input.sectionId && { 'current.sectionId': input.sectionId }),
    }).session(session);
    const excluded = new Set(input.excludeStudentIds);
    const result: PromotionResult = { promoted: 0, graduated: 0, retained: 0, skipped: 0 };

    for (const student of students) {
      const entry = student.classHistory.findLast(
        (h) => h.sessionId === from._id && h.outcome === 'IN_PROGRESS',
      );
      if (!entry || student.classHistory.some((h) => h.sessionId === to._id)) {
        result.skipped += 1;
        continue;
      }
      entry.endDate = from.endDate;

      const moveTo = (classId: string, sectionId: string, entryType: 'PROMOTED' | 'RETAINED') => {
        student.classHistory.push({
          sessionId: to._id,
          classId,
          sectionId,
          entryType,
          outcome: 'IN_PROGRESS',
          startDate: to.startDate,
          endDate: null,
          sectionChanges: [],
        });
        // Roll numbers are given again in the new session.
        student.set('current', { sessionId: to._id, classId, sectionId });
      };

      if (excluded.has(student._id)) {
        entry.outcome = 'RETAINED';
        moveTo(cls._id, student.current.sectionId, 'RETAINED');
        result.retained += 1;
      } else if (!nextClass || !input.toSectionId) {
        entry.outcome = 'GRADUATED';
        student.status = 'GRADUATED';
        result.graduated += 1;
      } else {
        entry.outcome = 'PROMOTED';
        moveTo(nextClass._id, input.toSectionId, 'PROMOTED');
        result.promoted += 1;
      }
      await student.save({ session });
    }

    await writeAudit(session, {
      action: 'CLASS_PROMOTE',
      userId: user.id,
      entity: 'class',
      entityId: cls._id,
      after: {
        fromSession: from.name,
        toSession: to.name,
        sectionId: input.sectionId ?? null,
        toClassId: nextClass?._id ?? null,
        toSectionId: input.toSectionId ?? null,
        ...result,
      },
    });
    return result;
  });
}
