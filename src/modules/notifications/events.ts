import { adminsWith } from '../../common/permissions.js';
import { todayString } from '../../common/utils/dates.js';
import { Student } from '../students/students.model.js';
import { User } from '../users/users.model.js';
import { messages } from './messages.js';
import { inBackground, send, sendToParents, type Notice } from './notify.js';

/*
 * What happened at the school → who is told. Call these after the change is saved (never
 * inside the transaction: it may be retried or rolled back).
 */

async function namesOf(studentIds: string[]): Promise<Map<string, string>> {
  const students = await Student.find({ _id: { $in: studentIds } }, { fullName: 1 }).lean();
  return new Map(students.map((s) => [s._id, s.fullName]));
}

const feesNotice = (studentId: string, name: string, text: Notice['text']): Notice => ({
  text,
  channel: 'fees',
  data: { type: 'fees', studentId, studentName: name },
});

export function vouchersMade(
  vouchers: { studentId: string; feeMonth: string; totalAmount: number; dueDate: Date }[],
): void {
  if (vouchers.length === 0) return;
  inBackground(async () => {
    const names = await namesOf(vouchers.map((v) => v.studentId));
    await sendToParents(
      vouchers.map((v) => {
        const name = names.get(v.studentId) ?? '';
        return {
          studentId: v.studentId,
          notice: feesNotice(
            v.studentId,
            name,
            messages.voucherMade(name, v.feeMonth, v.totalAmount, v.dueDate),
          ),
        };
      }),
    );
  });
}

export function paymentSaved(payment: {
  _id: string;
  studentId: string;
  amount: number;
  receiptNo: string;
  status: string;
}): void {
  inBackground(async () => {
    const name = (await namesOf([payment.studentId])).get(payment.studentId) ?? '';
    await sendToParents([
      {
        studentId: payment.studentId,
        notice: feesNotice(
          payment.studentId,
          name,
          messages.paymentReceived(name, payment.amount, payment.receiptNo),
        ),
      },
    ]);
    if (payment.status === 'NEEDS_REVIEW') {
      const admins = await User.find(adminsWith('FEES'), { _id: 1 }).lean();
      const notice: Notice = {
        text: messages.paymentReview(payment.receiptNo),
        channel: 'fees',
        data: { type: 'paymentReview', paymentId: payment._id },
      };
      await send(admins.map((a) => ({ userId: a._id, notice })));
    }
  });
}

/** Only today's attendance: a correction of an earlier day is not news. */
export function attendanceSaved(
  date: string,
  change: { absent: string[]; notAbsent: string[] },
): void {
  if (date !== todayString() || change.absent.length + change.notAbsent.length === 0) return;
  inBackground(async () => {
    const names = await namesOf([...change.absent, ...change.notAbsent]);
    const notices = (ids: string[], text: (name: string) => Notice['text']) =>
      ids.map((studentId) => {
        const name = names.get(studentId) ?? '';
        return {
          studentId,
          notice: {
            text: text(name),
            channel: 'attendance' as const,
            data: { type: 'attendance', studentId, studentName: name },
          },
        };
      });
    await sendToParents([
      ...notices(change.absent, messages.absent),
      ...notices(change.notAbsent, messages.notAbsent),
    ]);
  });
}

export function resultPublished(examName: string, studentIds: string[]): void {
  inBackground(async () => {
    const names = await namesOf(studentIds);
    await sendToParents(
      studentIds.map((studentId) => ({
        studentId,
        notice: {
          text: messages.resultPublished(names.get(studentId) ?? '', examName),
          channel: 'school',
          data: { type: 'result', studentId },
        },
      })),
    );
  });
}

interface ComplaintFields {
  _id: string;
  sectionId: string;
  studentName: string;
  className: string;
  parentUserId: string;
}

/** To the Admin and the teacher(s) of the child's section: the people who may open it. */
export function complaintFromParent(complaint: ComplaintFields, isNew: boolean): void {
  inBackground(async () => {
    const staff = await User.find(
      {
        $or: [
          adminsWith('COMPLAINTS'),
          { role: 'TEACHER', assignedSectionIds: complaint.sectionId },
        ],
      },
      { _id: 1 },
    ).lean();
    const notice: Notice = {
      text: (isNew ? messages.complaintNew : messages.complaintParentReply)(
        complaint.studentName,
        complaint.className,
      ),
      channel: 'school',
      data: { type: 'complaint', complaintId: complaint._id },
    };
    await send(staff.map((u) => ({ userId: u._id, notice })));
  });
}

export function complaintFromSchool(complaint: ComplaintFields, what: 'REPLY' | 'RESOLVED'): void {
  inBackground(() =>
    send([
      {
        userId: complaint.parentUserId,
        notice: {
          text: (what === 'REPLY' ? messages.complaintReply : messages.complaintResolved)(
            complaint.studentName,
          ),
          channel: 'school',
          data: { type: 'complaint', complaintId: complaint._id },
        },
      },
    ]),
  );
}

/** A new holiday goes to every parent and teacher, unless it is already over. */
export function holidayAdded(event: { name: string; startDate: string; endDate: string }): void {
  if (event.endDate < todayString()) return;
  inBackground(async () => {
    const active = await Student.distinct('_id', { status: 'ACTIVE' });
    const users = await User.find(
      { $or: [{ role: 'TEACHER' }, { role: 'PARENT', studentIds: { $in: active } }] },
      { _id: 1 },
    ).lean();
    const notice: Notice = {
      text: messages.holiday(event.name, event.startDate, event.endDate),
      channel: 'school',
      data: { type: 'holiday' },
    };
    await send(users.map((u) => ({ userId: u._id, notice })));
  });
}
