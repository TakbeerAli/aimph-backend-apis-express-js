import type { PipelineStage } from 'mongoose';
import type { AuthUser } from '../../common/middleware/auth.js';
import { hasFeature } from '../../common/permissions.js';
import {
  addMonths,
  businessDayEnd,
  businessDayStart,
  dateOnly,
  todayString,
  toYmd,
} from '../../common/utils/dates.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { notMarked, register, studentMonth } from '../attendance/attendance.reports.js';
import { attendancePercent } from '../attendance/attendance.rules.js';
import { CalendarEvent } from '../calendar/calendar.model.js';
import { dayInfo, eachDay, isWorkingDay, monthRange } from '../calendar/calendar.rules.js';
import { calendarRulesForRange } from '../calendar/calendar.service.js';
import { Certificate, CERTIFICATE_TYPES } from '../certificates/certificates.model.js';
import { listCertificates } from '../certificates/certificates.service.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Complaint } from '../complaints/complaints.model.js';
import { listFeeStructures } from '../fee-structures/fee-structures.service.js';
import { Payment, PAYMENT_METHODS, PAYMENT_STATUSES } from '../payments/payments.model.js';
import { listPayments, studentFeeHistory } from '../payments/payments.service.js';
import { COLLECTED_AMOUNT, COUNTED_PAYMENT } from '../reports/collection.js';
import { classWise, statusList } from '../reports/reports.service.js';
import { AcademicSession } from '../sessions/sessions.model.js';
import { Student } from '../students/students.model.js';
import { studentRecordFor } from '../students/students.record.js';
import { escapeRegex } from '../students/students.search.js';
import { subjectKeyOf } from '../tests/tests.engine.js';
import { TEST_TYPE_VALUES } from '../tests/tests.models.js';
import {
  classTestReport,
  listTests,
  overviewReport,
  studentTestReport,
  teacherTestReport,
} from '../tests/tests.service.js';
import { User } from '../users/users.model.js';
import { activeSections, listTeachers } from '../users/users.service.js';
import { Visitor } from '../visitors/visitors.model.js';
import {
  findOneStudent,
  oneOf,
  periodArg,
  placeArg,
  placeFilter,
  str,
  text,
  ym,
  type Args,
  type ToolSpec,
} from './assistant.common.js';

/*
 * More read-only tools: one student's full record, admissions, monthly attendance and fees,
 * payments, tests, complaints, visitors, staff, classes, calendar and certificates.
 *
 * Kept out on purpose: phone numbers, addresses, CNIC / B-form numbers, and the text of
 * complaints and replies (their subject and status are enough to answer questions).
 */

const LIST = 15;

const CLASS = str('Optional class or section');
const FROM = str('YYYY-MM-DD');
const TO = str('YYYY-MM-DD');
const MONTH = str('YYYY-MM; empty = this month');

const object = (properties: Record<string, unknown>, required?: string[]) => ({
  type: 'object',
  properties,
  ...(required && { required }),
});

export const MORE_SPECS: ToolSpec[] = [
  {
    name: 'student_details',
    description:
      "One student's full record: class, age, admission, leaving, fees, vouchers, payments, attendance, test averages, certificates, complaints.",
    parameters: object(
      { student: str('Name or admission no.'), month: str('Attendance month YYYY-MM') },
      ['student'],
    ),
  },
  {
    name: 'student_counts',
    description:
      'Number of students: active, left, graduated, boys, girls; and who was admitted or left between two dates.',
    parameters: object({ class: CLASS, from: FROM, to: TO }),
  },
  {
    name: 'attendance_month',
    description:
      'Attendance of a whole month: percent per section, days not marked, students with most absences.',
    parameters: object({ month: MONTH, class: CLASS }),
  },
  {
    name: 'fee_month',
    description:
      "Who has or has not paid the fee of a month (e.g. this month): paid / partly paid / unpaid counts, names, and billed, paid, pending per class (paid on that month's vouchers; for money received use fee_collection).",
    parameters: object({ month: MONTH, class: CLASS }),
  },
  {
    name: 'payments',
    description:
      'Fee receipts (money received): how much each person (teacher, admin) collected, and search by student, father or receipt no., dates, method.',
    parameters: object({
      query: str('Optional name or receipt no.'),
      from: FROM,
      to: TO,
      method: { type: 'string', enum: [...PAYMENT_METHODS, ''] },
      status: { type: 'string', enum: [...PAYMENT_STATUSES, ''] },
    }),
  },
  {
    name: 'class_tests',
    description:
      'Daily, weekly and monthly class tests (not exams): list, averages, best and weakest students of a class, tests per teacher.',
    parameters: object({
      from: FROM,
      to: TO,
      class: CLASS,
      subject: str('Optional subject'),
      type: { type: 'string', enum: [...TEST_TYPE_VALUES, ''] },
    }),
  },
  {
    name: 'complaints',
    description: "Parents' complaints: counts by status and category, and the latest ones.",
    parameters: object({
      status: { type: 'string', enum: ['OPEN', 'RESOLVED', ''], description: 'OPEN = unresolved' },
      student: str('Optional student name'),
    }),
  },
  {
    name: 'visitors',
    description: 'Visitor register between two dates (default this month).',
    parameters: object({ from: FROM, to: TO, query: str('Optional visitor, student or reason') }),
  },
  {
    name: 'staff_and_classes',
    description:
      'Teachers and their sections, sections without a teacher, classes with student numbers and fee rates.',
    parameters: object({ teacher: str('Optional teacher name'), class: CLASS }),
  },
  {
    name: 'calendar_and_certificates',
    description:
      'about=calendar: holidays, working days, session dates; leave from/to empty for the coming holidays. about=certificates: issued certificates.',
    parameters: object(
      {
        about: { type: 'string', enum: ['calendar', 'certificates'] },
        from: FROM,
        to: TO,
        query: str('Certificates: optional name or number'),
        type: {
          type: 'string',
          enum: [...CERTIFICATE_TYPES, ''],
          description: 'SLC leaving, CC character, BF bona fide, DOB birth, EXP staff experience',
        },
      },
      ['about'],
    ),
  },
];

/* ---------- Helpers ---------- */

const day = (d: Date) => todayString(d);
const thisMonth = () => {
  const today = todayString();
  return { from: `${today.slice(0, 7)}-01`, to: today };
};
const more = (total: number, shown: number) =>
  total > shown ? { note: `Only ${shown} of ${total} are listed.` } : {};
const regex = (q: string) => new RegExp(escapeRegex(q), 'i');
const between = (p: { from: string; to: string }) => ({
  $gte: businessDayStart(p.from),
  $lt: businessDayEnd(p.to),
});

function monthArg(args: Args): string | null {
  const month = text(args.month).slice(0, 7) || todayString().slice(0, 7);
  return ym.safeParse(month).success ? month : null;
}
const BAD_MONTH = { error: 'month must be YYYY-MM' };

async function sectionLabels(): Promise<Map<string, string>> {
  return new Map((await activeSections()).map((s) => [s.sectionId, s.label]));
}

const countBy = <T>(items: T[], key: (item: T) => string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
};

/* ---------- One student ---------- */

async function studentDetails(user: AuthUser, args: Args) {
  const month = monthArg(args);
  if (!month) return BAD_MONTH;
  const found = await findOneStudent(user, text(args.student));
  if ('error' in found) return found;
  const [record, history, tests] = await Promise.all([
    studentRecordFor(user, found.id),
    hasFeature(user, 'FEES') ? studentFeeHistory(user, found.id) : null,
    hasFeature(user, 'TESTS') ? studentTestReport(user, found.id, {}) : null,
  ]);
  const s = record.student;
  const active = s.status === 'ACTIVE';
  const att =
    active && hasFeature(user, 'ATTENDANCE') ? await studentMonth(user, found.id, month) : null;
  const vouchers = (history?.vouchers ?? []).filter((v) => v.status !== 'CANCELLED');
  const payments = (history?.payments ?? []).filter((p) => p.status !== 'REVERSED');
  return {
    name: s.fullName,
    admissionNo: s.admissionNoText,
    father: s.guardian.fatherName,
    gender: s.gender,
    dateOfBirth: s.dateOfBirth ? toYmd(s.dateOfBirth) : null,
    status: s.status,
    class: [s.currentClassName, s.currentSectionName].filter(Boolean).join('-'),
    rollNo: s.current.rollNo ?? null,
    session: s.currentSessionName,
    admittedOn: s.admissionDate ? toYmd(s.admissionDate) : null,
    admittedInClass: s.admissionClassName,
    previousSchool: s.previousSchool || null,
    ...(record.withdrawal && {
      left: { date: record.withdrawal.date, reason: record.withdrawal.reason },
    }),
    ...(history && {
      fees: {
        ...record.fees.totals,
        latestVouchers: vouchers.slice(0, 6).map((v) => ({
          month: v.feeMonth,
          total: v.totalAmount,
          paid: v.paidAmount,
          balance: v.balance,
          due: toYmd(v.dueDate),
          status: v.status,
        })),
        latestPayments: payments.slice(0, 5).map((p) => ({
          date: day(p.paidAt),
          amount: p.amount,
          method: p.method,
          receiptNo: p.receiptNo,
        })),
      },
    }),
    ...(att && {
      attendanceMonth: {
        month,
        present: att.present + att.late,
        late: att.late,
        absent: att.absent,
        leave: att.leave,
        percent: att.percent,
        notPresentOn: att.days
          .filter((d) => !d.future && (d.status === 'ABSENT' || d.status === 'LEAVE'))
          .map((d) => `${d.date} ${d.status}`),
      },
    }),
    attendanceBySession: record.attendance.sessions.map((a) => ({
      session: a.sessionName,
      present: a.present,
      absent: a.absent,
      leave: a.leave,
      percent: a.percent,
    })),
    ...(tests && {
      classTests: {
        averagePercent: tests.average,
        subjects: tests.subjects.map((x) => ({
          subject: x.subjectName,
          tests: x.tests.length,
          averagePercent: x.average,
        })),
      },
    }),
    certificates: record.certificates
      .slice(0, 5)
      .map((c) => ({ type: c.type, no: c.certificateNo, date: c.issueDate, status: c.status })),
    complaints: record.complaints
      .slice(0, 5)
      .map((c) => ({ subject: c.subject, status: c.status, date: c.createdAt.slice(0, 10) })),
    visits: record.visits.length,
    ...(hasFeature(user, 'PARENT_LOGINS') && { parentHasAppLogin: record.parentLogin !== null }),
  };
}

/* ---------- Counting students ---------- */

async function studentCounts(args: Args) {
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const inPlace = place
    ? place.sectionId
      ? { 'current.sectionId': place.sectionId }
      : { 'current.classId': place.classId }
    : {};
  const wantsPeriod = !!(text(args.from) || text(args.to));
  const period = periodArg(args, thisMonth());
  if ('error' in period) return period;
  const range = { $gte: dateOnly(period.from), $lte: dateOnly(period.to) };
  const names = { fullName: 1, admissionNo: 1, current: 1 } as const;
  const admittedWhere = { ...inPlace, admissionDate: range };
  const leftWhere = { ...inPlace, 'withdrawal.date': range };
  const [groups, admitted, admittedCount, left, leftCount, labels] = await Promise.all([
    Student.aggregate<{ _id: { status: string; gender?: string }; n: number }>([
      { $match: inPlace },
      { $group: { _id: { status: '$status', gender: '$gender' }, n: { $sum: 1 } } },
    ]),
    Student.find(admittedWhere, names).sort({ admissionDate: -1 }).limit(LIST).lean(),
    Student.countDocuments(admittedWhere),
    Student.find(leftWhere, names).sort({ 'withdrawal.date': -1 }).limit(LIST).lean(),
    Student.countDocuments(leftWhere),
    sectionLabels(),
  ]);
  const count = (status: string, gender?: string) =>
    groups
      .filter((g) => g._id.status === status && (!gender || g._id.gender === gender))
      .reduce((n, g) => n + g.n, 0);
  const line = (s: (typeof admitted)[number]) =>
    [s.fullName, formatAdmissionNo(s.admissionNo), labels.get(s.current?.sectionId)]
      .filter(Boolean)
      .join(', ');
  return {
    scope: place?.label ?? 'whole school',
    active: count('ACTIVE'),
    activeBoys: count('ACTIVE', 'MALE'),
    activeGirls: count('ACTIVE', 'FEMALE'),
    left: count('WITHDRAWN'),
    graduated: count('GRADUATED'),
    period: { ...period, ...(!wantsPeriod && { meaning: 'this month' }) },
    admittedInPeriod: { count: admittedCount, students: admitted.map(line) },
    leftInPeriod: { count: leftCount, students: left.map(line) },
  };
}

/* ---------- Attendance of a month ---------- */

async function attendanceMonth(user: AuthUser, args: Args) {
  const month = monthArg(args);
  if (!month) return BAD_MONTH;
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const today = todayString();
  const { from, to } = monthRange(month);
  if (from > today) return { error: 'That month is in the future.' };
  const upTo = to < today ? to : today;
  const sections = (await activeSections()).filter(
    (s) =>
      !place || (place.sectionId ? s.sectionId === place.sectionId : s.classId === place.classId),
  );
  const [{ weeklyOffDays, events }, sheets, waiting] = await Promise.all([
    calendarRulesForRange(from, upTo),
    AttendanceSheet.find(
      { date: { $gte: from, $lte: upTo }, sectionId: { $in: sections.map((s) => s.sectionId) } },
      { date: 1, sectionId: 1, counts: 1, entries: 1 },
    ).lean(),
    notMarked(user, from, upTo),
  ]);
  // Like the app's register: only working days count.
  const counted = sheets.filter((s) => isWorkingDay(s.date, weeklyOffDays, events));
  const rows = sections.map((section) => {
    const own = counted.filter((s) => s.sectionId === section.sectionId);
    const sum = (k: 'present' | 'late' | 'absent' | 'leave' | 'total') =>
      own.reduce((n, s) => n + s.counts[k], 0);
    return {
      section: section.label,
      daysMarked: own.length,
      daysNotMarked: waiting.items.filter((i) => i.sectionId === section.sectionId).length,
      attended: sum('present') + sum('late'),
      total: sum('total'),
      absences: sum('absent'),
      percent: attendancePercent(sum('present') + sum('late'), sum('total')),
    };
  });
  const total = (k: 'attended' | 'total' | 'absences') => rows.reduce((n, r) => n + r[k], 0);

  const marked = rows
    .filter((r) => r.daysMarked > 0)
    .sort((a, b) => (a.percent ?? 0) - (b.percent ?? 0));

  // Most absences: from the register for one section, else counted from the sheets.
  let mostAbsent: { name: string; section: string; absent: number; percent?: number | null }[];
  if (place?.sectionId) {
    const book = await register(user, place.sectionId, month);
    mostAbsent = book.rows
      .filter((r) => r.totals.absent > 0)
      .sort((a, b) => b.totals.absent - a.totals.absent)
      .slice(0, 10)
      .map((r) => ({
        name: r.fullName,
        section: place.label,
        absent: r.totals.absent,
        percent: r.totals.percent,
      }));
  } else {
    const absences = new Map<string, { n: number; sectionId: string }>();
    for (const sheet of counted) {
      for (const e of sheet.entries) {
        if (e.status !== 'ABSENT') continue;
        const n = (absences.get(e.studentId)?.n ?? 0) + 1;
        absences.set(e.studentId, { n, sectionId: sheet.sectionId });
      }
    }
    const top = [...absences].sort(([, a], [, b]) => b.n - a.n).slice(0, 10);
    const names = new Map(
      (await Student.find({ _id: { $in: top.map(([id]) => id) } }, { fullName: 1 }).lean()).map(
        (s) => [s._id, s.fullName],
      ),
    );
    const labels = new Map(sections.map((s) => [s.sectionId, s.label]));
    mostAbsent = top.map(([id, a]) => ({
      name: names.get(id) ?? 'Unknown',
      section: labels.get(a.sectionId) ?? '',
      absent: a.n,
    }));
  }
  return {
    month,
    upTo,
    scope: place?.label ?? 'whole school',
    percent: attendancePercent(total('attended'), total('total')),
    absences: total('absences'),
    // Short and in order, so that a small model cannot misread it.
    sectionsWithAttendance: `${marked.length} of ${rows.filter((r) => r.daysMarked + r.daysNotMarked > 0).length}`,
    lowestPercentFirst: marked.map((r) => ({
      section: r.section,
      percent: r.percent,
      absences: r.absences,
      daysMarked: r.daysMarked,
      daysNotMarked: r.daysNotMarked,
    })),
    noAttendanceMarkedAtAll: rows
      .filter((r) => r.daysMarked === 0 && r.daysNotMarked > 0)
      .map((r) => r.section)
      .join(', '),
    mostAbsent,
  };
}

/* ---------- Fees ---------- */

async function feeMonth(args: Args) {
  const month = monthArg(args);
  if (!month) return BAD_MONTH;
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const [classes, list, labels] = await Promise.all([
    classWise({ feeMonth: month }),
    statusList({ feeMonth: month, ...placeFilter(place) }),
    sectionLabels(),
  ]);
  const vouchers = list.vouchers as {
    fullName: string;
    sectionId: string;
    totalAmount: number;
    paidAmount: number;
    waivedAmount: number;
    balance: number;
    status: string;
  }[];
  const sum = (k: 'totalAmount' | 'paidAmount' | 'waivedAmount' | 'balance') =>
    vouchers.reduce((n, v) => n + v[k], 0);
  const owing = vouchers.filter((v) => v.balance > 0).sort((a, b) => b.balance - a.balance);
  return {
    month,
    scope: place?.label ?? 'whole school',
    vouchers: vouchers.length,
    ...(vouchers.length === 0 && { note: 'No fee vouchers were made for this month.' }),
    byStatus: countBy(vouchers, (v) => v.status),
    billed: sum('totalAmount'),
    paidOnTheseVouchers: sum('paidAmount'),
    waived: sum('waivedAmount'),
    pending: sum('balance'),
    ...(!place && {
      classes: classes.classes.map((c) => ({
        class: c.className,
        billed: c.generated,
        paid: c.collected,
        pending: c.pending,
        percentCollected: c.percentCollected,
      })),
    }),
    notPaid: {
      count: owing.length,
      students: owing.slice(0, LIST).map((v) => ({
        name: v.fullName,
        section: labels.get(v.sectionId) ?? '',
        balance: v.balance,
      })),
      ...more(owing.length, LIST),
    },
  };
}

async function paymentsTool(user: AuthUser, args: Args) {
  const q = text(args.query).slice(0, 60);
  const dated = !!(text(args.from) || text(args.to));
  const status = oneOf(args.status, PAYMENT_STATUSES);
  // A name or a status is looked up over all dates unless dates are given.
  const allDates = !dated && (!!q || !!status);
  const period = periodArg(args, thisMonth());
  if ('error' in period) return period;
  const method = oneOf(args.method, PAYMENT_METHODS);
  const [page, collectors] = await Promise.all([
    listPayments(user, {
      page: 1,
      limit: LIST,
      sort: '-paidAt',
      ...(q && { q }),
      ...(!allDates && period),
      ...(method && { method }),
      ...(status && { status }),
    }),
    q || status
      ? []
      : Payment.aggregate<{ _id: string; amount: number; receipts: number }>([
          {
            $match: { ...COUNTED_PAYMENT, paidAt: between(period), ...(method && { method }) },
          },
          {
            $group: {
              _id: '$receivedBy',
              amount: { $sum: COLLECTED_AMOUNT },
              receipts: { $sum: 1 },
            },
          },
          { $sort: { amount: -1 } },
        ] as PipelineStage[]),
  ]);
  const [students, users] = await Promise.all([
    Student.find(
      { _id: { $in: page.items.map((p) => p.studentId) } },
      { fullName: 1, admissionNo: 1 },
    ).lean(),
    User.find(
      { _id: { $in: [...page.items.map((p) => p.receivedBy), ...collectors.map((c) => c._id)] } },
      { fullName: 1 },
    ).lean(),
  ]);
  const student = new Map(students.map((s) => [s._id, s]));
  const staff = new Map(users.map((u) => [u._id, u.fullName]));
  return {
    period: allDates ? 'all dates' : period,
    found: page.total,
    ...(collectors.length > 0 && {
      collectedBy: collectors.map((c) => ({
        name: staff.get(c._id) ?? 'Unknown',
        amount: c.amount,
        receipts: c.receipts,
      })),
    }),
    receipts: page.items.map((p) => ({
      date: day(p.paidAt),
      receiptNo: p.receiptNo,
      student: student.get(p.studentId)?.fullName ?? 'Unknown',
      amount: p.amount,
      method: p.method,
      status: p.status,
      collectedBy: staff.get(p.receivedBy) ?? 'Unknown',
    })),
    ...more(page.total, LIST),
  };
}

/* ---------- Class tests ---------- */

async function classTests(user: AuthUser, args: Args) {
  const period = periodArg(args, thisMonth());
  if ('error' in period) return period;
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const type = oneOf(args.type, TEST_TYPE_VALUES);
  const filter = {
    ...period,
    ...(type && { type }),
    ...(text(args.subject) && { subjectKey: subjectKeyOf(text(args.subject)) }),
    // Both: a section filter alone would also bring other classes' whole-class tests.
    ...(place && { classId: place.classId }),
    ...(place?.sectionId && { sectionId: place.sectionId }),
  };
  const [overview, list, teachers, report] = await Promise.all([
    overviewReport(user, filter),
    listTests(user, { ...filter, page: 1, limit: LIST }),
    teacherTestReport(user, filter),
    place ? classTestReport(user, { ...filter, classId: place.classId }) : null,
  ]);
  const ranked = (report?.rows ?? [])
    .filter((r) => r.average !== null)
    .sort((a, b) => b.average! - a.average!)
    .map((r) => ({ name: r.studentName, section: r.sectionName, averagePercent: r.average }));
  return {
    period,
    scope: place?.label ?? 'whole school',
    submitted: overview.taken,
    inProgress: overview.inProgress,
    averagePercent: overview.average,
    tests: list.items.map((t) => ({
      date: toYmd(new Date(t.testDate)),
      type: t.type,
      class: [t.className, t.sectionName].filter(Boolean).join('-'),
      subject: t.subjectName,
      topic: t.topic || undefined,
      teacher: t.teacherName,
      status: t.status,
      averagePercent: t.average,
    })),
    ...more(list.total, LIST),
    ...(ranked.length > 0 && {
      best: ranked.slice(0, 5),
      weakest: ranked.slice(5).slice(-5).reverse(),
    }),
    ...(!place && {
      byTeacher: teachers.map((t) => ({
        teacher: t.teacherName,
        tests: t.daily + t.weekly + t.monthly,
        last: t.lastTestDate,
      })),
    }),
  };
}

/* ---------- Complaints and visitors ---------- */

async function complaintsTool(args: Args) {
  const student = text(args.student).slice(0, 60);
  const base = student ? { studentName: regex(student) } : {};
  const status = oneOf(args.status, ['OPEN', 'RESOLVED'] as const);
  const wanted = {
    ...base,
    ...(status === 'OPEN' && { status: { $in: ['OPEN' as const, 'IN_PROGRESS' as const] } }),
    ...(status === 'RESOLVED' && { status }),
  };
  const [all, items] = await Promise.all([
    Complaint.find(base, { status: 1, category: 1 }).lean(),
    Complaint.find(wanted, {
      studentName: 1,
      className: 1,
      category: 1,
      subject: 1,
      status: 1,
      createdAt: 1,
      replies: 1,
    })
      .sort({ createdAt: -1 })
      .limit(LIST)
      .lean(),
  ]);
  const matching = !status
    ? all
    : all.filter((c) => (c.status === 'RESOLVED') === (status === 'RESOLVED'));
  return {
    total: all.length,
    byStatus: countBy(all, (c) => c.status),
    listed: status ?? 'all',
    byCategory: countBy(matching, (c) => c.category),
    complaints: items.map((c) => ({
      date: day(c.createdAt),
      student: c.studentName,
      class: c.className,
      category: c.category,
      subject: c.subject,
      status: c.status,
      schoolReplied: c.replies.some((r) => r.byRole !== 'PARENT'),
    })),
    ...more(matching.length, LIST),
  };
}

async function visitorsTool(args: Args) {
  const period = periodArg(args, thisMonth());
  if ('error' in period) return period;
  const q = text(args.query).slice(0, 60);
  const where = {
    isDeleted: false,
    visitedAt: between(period),
    ...(q && { $or: [{ visitorName: regex(q) }, { studentName: regex(q) }, { reason: regex(q) }] }),
  };
  const [total, items] = await Promise.all([
    Visitor.countDocuments(where),
    Visitor.find(where, { phone: 0 }).sort({ visitedAt: -1 }).limit(LIST).lean(),
  ]);
  return {
    period,
    total,
    visitors: items.map((v) => ({
      date: day(v.visitedAt),
      name: v.visitorName,
      relation: v.relation || undefined,
      student: [v.studentName, v.className].filter(Boolean).join(', ') || undefined,
      reason: v.reason,
    })),
    ...more(total, LIST),
  };
}

/* ---------- Staff and classes ---------- */

async function staffAndClasses(args: Args) {
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const [{ items, unassignedSections }, classes, fees, counts, labels] = await Promise.all([
    listTeachers(),
    SchoolClass.find({ isActive: true, ...(place && { _id: place.classId }) })
      .sort({ sortOrder: 1 })
      .lean(),
    listFeeStructures({}),
    Student.aggregate<{ _id: string; n: number }>([
      { $match: { status: 'ACTIVE' } },
      { $group: { _id: '$current.sectionId', n: { $sum: 1 } } },
    ]),
    sectionLabels(),
  ]);
  const studentsIn = new Map(counts.map((c) => [c._id, c.n]));
  const feeOf = new Map(fees.map((f) => [f.classId, f]));
  const name = text(args.teacher).toLowerCase();
  const placeSections = new Set(
    place?.sectionId
      ? [place.sectionId]
      : classes.flatMap((c) => c.sections.filter((s) => s.isActive).map((s) => s._id)),
  );
  const teachers = items.filter(
    (t) =>
      (!name || t.fullName.toLowerCase().includes(name)) &&
      (!place || t.assignedSectionIds.some((s) => placeSections.has(s))),
  );
  const working = teachers.filter((t) => t.isActive);
  return {
    teachers: working.map((t) => ({
      name: t.fullName,
      sections: t.assignedSectionIds.map((s) => labels.get(s)).filter(Boolean),
      ...(t.permissions.length > 0 && { extraPermissions: t.permissions.map((p) => p.key) }),
      lastSignIn: t.lastLoginAt ? day(t.lastLoginAt) : 'never',
    })),
    teacherCount: working.length,
    switchedOff: teachers.filter((t) => !t.isActive).map((t) => t.fullName),
    // Asking about one teacher needs no class list.
    ...(!name && {
      sectionsWithoutTeacher: unassignedSections
        .filter((s) => placeSections.has(s.sectionId))
        .map((s) => s.label),
      classes: classes.map((c) => {
        const fee = feeOf.get(c._id);
        return {
          class: c.name,
          students: c.sections.reduce((n, s) => n + (studentsIn.get(s._id) ?? 0), 0),
          sections: c.sections
            .filter((s) => s.isActive)
            .map((s) => `${s.name}: ${studentsIn.get(s._id) ?? 0}`),
          ...(fee && {
            monthlyFee: fee.tuitionFee,
            admissionFee: fee.admissionFee,
            examFee: fee.examFee,
          }),
        };
      }),
    }),
  };
}

/* ---------- Calendar and certificates ---------- */

async function calendarTool(args: Args) {
  const session = await AcademicSession.findOne({ isCurrent: true }).lean();
  const today = todayString();
  // By default from today to the end of the session.
  const period = periodArg(args, {
    from: today,
    to: session && toYmd(session.endDate) >= today ? toYmd(session.endDate) : today,
  });
  if ('error' in period) return period;
  if (period.to > `${addMonths(period.from.slice(0, 7), 13)}-01`) {
    return { error: 'Choose at most one year.' };
  }
  const [{ weeklyOffDays, events }, next] = await Promise.all([
    calendarRulesForRange(period.from, period.to),
    // Always from today, whatever dates the model asked for.
    CalendarEvent.findOne({ isDeleted: false, type: 'HOLIDAY', endDate: { $gte: today } })
      .sort({ startDate: 1 })
      .lean(),
  ]);
  const days = eachDay(period.from, period.to);
  const info = dayInfo(today, weeklyOffDays, (await calendarRulesForRange(today, today)).events);
  const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return {
    session: session && {
      name: session.name,
      from: toYmd(session.startDate),
      to: toYmd(session.endDate),
    },
    today: [info.type, ...info.names].join(': '),
    nextHoliday: next
      ? { name: next.name, from: next.startDate, to: next.endDate }
      : 'No coming holiday is in the calendar.',
    weeklyOff: weeklyOffDays.map((d) => weekday[d]),
    period,
    workingDays: days.filter((d) => isWorkingDay(d, weeklyOffDays, events)).length,
    events: events.slice(0, 40).map((e) => ({
      type: e.type,
      name: e.name,
      from: e.startDate,
      to: e.endDate,
    })),
    ...more(events.length, 40),
  };
}

async function certificatesTool(args: Args) {
  const q = text(args.query).slice(0, 40);
  const type = oneOf(args.type, CERTIFICATE_TYPES);
  const dated = !!(text(args.from) || text(args.to));
  const period = periodArg(args, thisMonth());
  if ('error' in period) return period;
  const [page, totals] = await Promise.all([
    listCertificates({
      page: 1,
      limit: LIST,
      sort: '-issueDate',
      ...(q && { q }),
      ...(type && { type }),
      ...(dated && period),
    }),
    Certificate.aggregate<{ _id: string; n: number }>([
      {
        $match: {
          status: 'ISSUED',
          ...(dated && {
            issueDate: { $gte: dateOnly(period.from), $lte: dateOnly(period.to) },
          }),
        },
      },
      { $group: { _id: '$type', n: { $sum: 1 } } },
    ]),
  ]);
  return {
    period: dated ? period : 'all dates',
    issuedByType: Object.fromEntries(totals.map((t) => [t._id, t.n])),
    found: page.total,
    certificates: page.items.map((c) => ({
      no: c.certificateNo,
      type: c.type,
      name: c.snapshot.student.fullName,
      date: toYmd(c.issueDate),
      status: c.status,
      duplicate: c.isDuplicate || undefined,
    })),
    ...more(page.total, LIST),
  };
}

export const MORE_TOOLS: Record<string, (user: AuthUser, args: Args) => Promise<unknown>> = {
  student_details: studentDetails,
  student_counts: (_user, args) => studentCounts(args),
  attendance_month: attendanceMonth,
  fee_month: (_user, args) => feeMonth(args),
  payments: paymentsTool,
  class_tests: classTests,
  complaints: (_user, args) => complaintsTool(args),
  visitors: (_user, args) => visitorsTool(args),
  staff_and_classes: (_user, args) => staffAndClasses(args),
  calendar_and_certificates: async (user, args) => {
    if (text(args.about).toLowerCase() !== 'certificates') return calendarTool(args);
    return hasFeature(user, 'CERTIFICATES')
      ? certificatesTool(args)
      : { error: 'This user has no permission for certificates. Tell them so.' };
  },
};
