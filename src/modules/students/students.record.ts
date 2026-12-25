import { AppError } from '../../common/errors.js';
import { toYmd } from '../../common/utils/dates.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { hasFeature, type AdminFeature } from '../../common/permissions.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { attendancePercent } from '../attendance/attendance.rules.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { Certificate } from '../certificates/certificates.model.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Complaint } from '../complaints/complaints.model.js';
import { Payment } from '../payments/payments.model.js';
import { COLLECTED_AMOUNT, COUNTED_PAYMENT } from '../reports/collection.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { User } from '../users/users.model.js';
import { Visitor } from '../visitors/visitors.model.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { Student, type StudentAttrs } from './students.model.js';

/*
 * School Records (Admin): everything the school knows about one student, in one answer, for
 * current students and for those who left or graduated. Names (class, section, session,
 * staff) are resolved here so the app can show and print the record as it is.
 */

export interface StudentRecord {
  student: Omit<StudentAttrs, 'searchText' | 'classHistory' | 'withdrawal'> & {
    admissionNoText: string;
    admissionClassName: string | null;
    currentClassName: string;
    currentSectionName: string;
    currentSessionName: string;
  };
  classHistory: {
    sessionName: string;
    className: string;
    sectionName: string;
    rollNo: number | null;
    entryType: string;
    outcome: string;
    startDate: string;
    endDate: string | null;
    sectionChanges: { from: string; to: string; date: string; reason: string }[];
  }[];
  withdrawal: {
    date: string;
    reason: string;
    reasonNote: string | null;
    duesAction: string;
    duesAtWithdrawal: number;
    processedBy: string;
  } | null;
  fees: {
    sessions: {
      sessionName: string;
      generated: number;
      paid: number;
      waived: number;
      balance: number;
      vouchers: number;
    }[];
    totals: { generated: number; paid: number; waived: number; balance: number };
    payments: { count: number; collected: number; lastPaidAt: string | null };
  };
  attendance: {
    sessions: {
      sessionName: string;
      counted: number;
      present: number;
      late: number;
      absent: number;
      leave: number;
      percent: number | null;
    }[];
  };
  certificates: {
    _id: string;
    certificateNo: string;
    type: string;
    issueDate: string;
    status: string;
    isDuplicate: boolean;
  }[];
  complaints: {
    _id: string;
    subject: string;
    category: string;
    status: string;
    createdAt: string;
  }[];
  visits: {
    _id: string;
    visitorName: string;
    relation: string;
    reason: string;
    visitedAt: string;
  }[];
  parentLogin: { username: string; lastLoginAt: string | null } | null;
}

const ymd = (d: Date | null | undefined) => (d ? toYmd(d) : null);

/** The record without the parts this Admin's features do not cover (the app hides them). */
export async function studentRecordFor(
  user: AuthUser,
  id: string,
): Promise<StudentRecord & { hiddenParts: AdminFeature[] }> {
  const record = await studentRecord(id);
  const parts = [
    'FEES',
    'ATTENDANCE',
    'CERTIFICATES',
    'COMPLAINTS',
    'VISITORS',
    'PARENT_LOGINS',
  ] as const;
  const none = { generated: 0, paid: 0, waived: 0, balance: 0 };
  return {
    ...record,
    // So that the app hides these parts instead of showing "none" or 0.
    hiddenParts: parts.filter((f) => !hasFeature(user, f)),
    ...(!hasFeature(user, 'FEES') && {
      fees: {
        sessions: [],
        totals: none,
        payments: { count: 0, collected: 0, lastPaidAt: null },
      },
      withdrawal: record.withdrawal && { ...record.withdrawal, duesAtWithdrawal: 0 },
    }),
    ...(!hasFeature(user, 'ATTENDANCE') && { attendance: { sessions: [] } }),
    ...(!hasFeature(user, 'CERTIFICATES') && { certificates: [] }),
    ...(!hasFeature(user, 'COMPLAINTS') && { complaints: [] }),
    ...(!hasFeature(user, 'VISITORS') && { visits: [] }),
    ...(!hasFeature(user, 'PARENT_LOGINS') && { parentLogin: null }),
  };
}

export async function studentRecord(id: string): Promise<StudentRecord> {
  const doc = await Student.findById(id).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Student not found.');

  const classIds = new Set([
    doc.current.classId,
    ...doc.classHistory.map((h) => h.classId),
    ...(doc.admissionClassId ? [doc.admissionClassId] : []),
  ]);

  const [
    sessions,
    classes,
    voucherRows,
    paymentRows,
    attendanceRows,
    certificates,
    complaints,
    visits,
    parent,
  ] = await Promise.all([
    AcademicSession.find({}, { name: 1, startDate: 1 }).lean(),
    SchoolClass.find({ _id: { $in: [...classIds] } }, { name: 1, sections: 1 }).lean(),
    Voucher.aggregate<{
      _id: string;
      generated: number;
      paid: number;
      waived: number;
      balance: number;
      vouchers: number;
    }>([
      { $match: { studentId: id, status: { $ne: 'CANCELLED' } } },
      {
        $group: {
          _id: '$sessionId',
          generated: { $sum: '$totalAmount' },
          paid: { $sum: '$paidAmount' },
          waived: { $sum: '$waivedAmount' },
          balance: { $sum: '$balance' },
          vouchers: { $sum: 1 },
        },
      },
    ]),
    Payment.aggregate<{ _id: null; count: number; collected: number; lastPaidAt: Date }>([
      { $match: { studentId: id, ...COUNTED_PAYMENT } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          collected: { $sum: COLLECTED_AMOUNT },
          lastPaidAt: { $max: '$paidAt' },
        },
      },
    ]),
    AttendanceSheet.aggregate<{ _id: { sessionId: string; status: string }; n: number }>([
      { $match: { 'entries.studentId': id } },
      { $unwind: '$entries' },
      { $match: { 'entries.studentId': id } },
      { $group: { _id: { sessionId: '$sessionId', status: '$entries.status' }, n: { $sum: 1 } } },
    ]),
    Certificate.find(
      { studentId: id },
      { certificateNo: 1, type: 1, issueDate: 1, status: 1, isDuplicate: 1 },
    )
      .sort({ issueDate: -1 })
      .lean(),
    Complaint.find({ studentId: id }, { subject: 1, category: 1, status: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .lean(),
    Visitor.find(
      { studentId: id, isDeleted: false },
      { visitorName: 1, relation: 1, reason: 1, visitedAt: 1 },
    )
      .sort({ visitedAt: -1 })
      .lean(),
    User.findOne({ role: 'PARENT', studentIds: id }, { username: 1, lastLoginAt: 1 }).lean(),
  ]);

  const sessionName = new Map(sessions.map((s) => [s._id, s.name]));
  const sessionStart = new Map(sessions.map((s) => [s._id, s.startDate.getTime()]));
  const classById = new Map(classes.map((c) => [c._id, c]));
  const className = (classId: string) => classById.get(classId)?.name ?? '—';
  const sectionName = (classId: string, sectionId: string) =>
    classById.get(classId)?.sections.find((s) => s._id === sectionId)?.name ?? '—';
  // Section changes only store section ids: look them up in any of the student's classes.
  const anySectionName = (sectionId: string) => {
    for (const c of classes) {
      const found = c.sections.find((s) => s._id === sectionId);
      if (found) return found.name;
    }
    return '—';
  };
  const bySessionStart = (a: string, b: string) =>
    (sessionStart.get(a) ?? 0) - (sessionStart.get(b) ?? 0);

  const staffIds = [doc.withdrawal?.processedBy].filter((x): x is string => !!x);
  const staff = staffIds.length
    ? await User.find({ _id: { $in: staffIds } }, { fullName: 1 }).lean()
    : [];
  const staffName = new Map(staff.map((u) => [u._id, u.fullName]));

  const feeSessions = [...voucherRows]
    .sort((a, b) => bySessionStart(a._id, b._id))
    .map((r) => ({
      sessionName: sessionName.get(r._id) ?? '—',
      generated: r.generated,
      paid: r.paid,
      waived: r.waived,
      balance: r.balance,
      vouchers: r.vouchers,
    }));
  const feeTotals = feeSessions.reduce(
    (t, s) => ({
      generated: t.generated + s.generated,
      paid: t.paid + s.paid,
      waived: t.waived + s.waived,
      balance: t.balance + s.balance,
    }),
    { generated: 0, paid: 0, waived: 0, balance: 0 },
  );

  const attendanceBySession = new Map<
    string,
    { present: number; late: number; absent: number; leave: number }
  >();
  for (const row of attendanceRows) {
    const counts = attendanceBySession.get(row._id.sessionId) ?? {
      present: 0,
      late: 0,
      absent: 0,
      leave: 0,
    };
    const key = row._id.status.toLowerCase() as keyof typeof counts;
    if (key in counts) counts[key] += row.n;
    attendanceBySession.set(row._id.sessionId, counts);
  }

  const payments = paymentRows[0];
  const { searchText: _s, classHistory, withdrawal, ...rest } = doc;
  void _s;

  return {
    student: {
      ...rest,
      admissionNoText: formatAdmissionNo(doc.admissionNo),
      admissionClassName: doc.admissionClassId ? className(doc.admissionClassId) : null,
      currentClassName: className(doc.current.classId),
      currentSectionName: sectionName(doc.current.classId, doc.current.sectionId),
      currentSessionName: sessionName.get(doc.current.sessionId) ?? '—',
    },
    classHistory: [...classHistory]
      .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())
      .map((h) => ({
        sessionName: sessionName.get(h.sessionId) ?? '—',
        className: className(h.classId),
        sectionName: sectionName(h.classId, h.sectionId),
        rollNo: h.rollNo ?? null,
        entryType: h.entryType,
        outcome: h.outcome,
        startDate: toYmd(h.startDate),
        endDate: ymd(h.endDate),
        sectionChanges: h.sectionChanges.map((c) => ({
          from: anySectionName(c.fromSectionId),
          to: anySectionName(c.toSectionId),
          date: toYmd(c.date),
          reason: c.reason,
        })),
      })),
    withdrawal: withdrawal
      ? {
          date: toYmd(withdrawal.date),
          reason: withdrawal.reason,
          reasonNote: withdrawal.reasonNote ?? null,
          duesAction: withdrawal.duesAction,
          duesAtWithdrawal: withdrawal.duesAtWithdrawal,
          processedBy: staffName.get(withdrawal.processedBy) ?? '—',
        }
      : null,
    fees: {
      sessions: feeSessions,
      totals: feeTotals,
      payments: {
        count: payments?.count ?? 0,
        collected: payments?.collected ?? 0,
        lastPaidAt: payments?.lastPaidAt ? payments.lastPaidAt.toISOString() : null,
      },
    },
    attendance: {
      sessions: [...attendanceBySession.entries()]
        .sort(([a], [b]) => bySessionStart(a, b))
        .map(([sessionId, c]) => {
          const counted = c.present + c.late + c.absent + c.leave;
          return {
            sessionName: sessionName.get(sessionId) ?? '—',
            counted,
            ...c,
            percent: attendancePercent(c.present + c.late, counted),
          };
        }),
    },
    certificates: certificates.map((c) => ({
      _id: c._id,
      certificateNo: c.certificateNo,
      type: c.type,
      issueDate: toYmd(c.issueDate),
      status: c.status,
      isDuplicate: c.isDuplicate,
    })),
    complaints: complaints.map((c) => ({
      _id: c._id,
      subject: c.subject,
      category: c.category,
      status: c.status,
      createdAt: c.createdAt.toISOString(),
    })),
    visits: visits.map((v) => ({
      _id: v._id,
      visitorName: v.visitorName,
      relation: v.relation,
      reason: v.reason,
      visitedAt: v.visitedAt.toISOString(),
    })),
    parentLogin: parent
      ? {
          username: parent.username,
          lastLoginAt: parent.lastLoginAt ? parent.lastLoginAt.toISOString() : null,
        }
      : null,
  };
}
