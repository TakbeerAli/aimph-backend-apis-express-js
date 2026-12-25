import type { AuthUser } from '../../common/middleware/auth.js';
import { hasFeature } from '../../common/permissions.js';
import { currentFeeMonth, today, todayString } from '../../common/utils/dates.js';
import { Payment, type PaymentDoc } from '../payments/payments.model.js';
import {
  collectionSummary,
  dayRange,
  emptyByMethod,
  monthRange,
  type CollectionSummary,
} from '../reports/collection.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { Student } from '../students/students.model.js';
import { OPEN_BALANCE, Voucher } from '../vouchers/vouchers.model.js';

export interface Dashboard {
  date: string;
  feeMonth: string;
  todayCollection: CollectionSummary;
  monthCollection: CollectionSummary;
  /** Open balances of the current session. */
  totalPending: number;
  activeStudents: number;
  /** Students with at least one overdue voucher in the current session. */
  defaulters: number;
  recentPayments: PaymentDoc[];
}

/**
 * Admin: school totals. Teacher: collections from their own receipts; pending, students and
 * defaulters for their sections. An Admin without the fees feature gets no amounts.
 */
export async function getDashboard(user: AuthUser): Promise<Dashboard> {
  const isTeacher = user.role === 'TEACHER';
  const ownReceipts = isTeacher ? { receivedBy: user.id } : {};
  const inSections = isTeacher ? { $in: user.assignedSectionIds } : null;
  const date = todayString();
  const feeMonth = currentFeeMonth();
  const currentSession = await AcademicSession.findOne({ isCurrent: true }, { _id: 1 }).lean();

  const openInSession = currentSession
    ? {
        ...OPEN_BALANCE,
        sessionId: currentSession._id,
        ...(inSections && { sectionId: inSections }),
      }
    : null;

  const [
    todayCollection,
    monthCollection,
    pendingRows,
    activeStudents,
    defaulterIds,
    recentPayments,
  ] = await Promise.all([
    collectionSummary({ paidAt: dayRange(date), ...ownReceipts }),
    collectionSummary({ paidAt: monthRange(feeMonth), ...ownReceipts }),
    openInSession
      ? Voucher.aggregate<{ total: number }>([
          { $match: openInSession },
          { $group: { _id: null, total: { $sum: '$balance' } } },
        ])
      : [],
    Student.countDocuments({
      status: 'ACTIVE',
      ...(inSections && { 'current.sectionId': inSections }),
    }),
    openInSession
      ? Voucher.distinct('studentId', { ...openInSession, dueDate: { $lt: today() } })
      : [],
    Payment.find(ownReceipts).sort({ paidAt: -1 }).limit(5),
  ]);

  if (user.role === 'ADMIN' && !hasFeature(user, 'FEES')) {
    const none = { total: 0, count: 0, byMethod: emptyByMethod() };
    return {
      date,
      feeMonth,
      todayCollection: none,
      monthCollection: none,
      totalPending: 0,
      activeStudents,
      defaulters: 0,
      recentPayments: [],
    };
  }
  return {
    date,
    feeMonth,
    todayCollection,
    monthCollection,
    totalPending: pendingRows[0]?.total ?? 0,
    activeStudents,
    defaulters: defaulterIds.length,
    recentPayments,
  };
}
