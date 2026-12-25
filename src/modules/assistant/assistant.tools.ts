import type { AuthUser } from '../../common/middleware/auth.js';
import { hasFeature, type AdminFeature } from '../../common/permissions.js';
import { businessDayEnd, businessDayStart, todayString } from '../../common/utils/dates.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { sectionsStatus } from '../attendance/attendance.reports.js';
import { Complaint } from '../complaints/complaints.model.js';
import { getDashboard } from '../dashboard/dashboard.service.js';
import { monthEntries, yearSummary } from '../expenses/expenses.service.js';
import { Payment } from '../payments/payments.model.js';
import { collectionSummary } from '../reports/collection.js';
import { defaulters, previousSessionDues } from '../reports/reports.service.js';
import { Exam } from '../results/results.models.js';
import { examResults } from '../results/results.service.js';
import { Student } from '../students/students.model.js';
import { listStudents } from '../students/students.service.js';
import { activeSections } from '../users/users.service.js';
import { Visitor } from '../visitors/visitors.model.js';
import {
  placeArg,
  placeFilter,
  str,
  text,
  ym,
  ymd,
  type Args,
  type ToolSpec,
} from './assistant.common.js';
import { MORE_SPECS, MORE_TOOLS } from './assistant.moreTools.js';

/*
 * Read-only tools the assistant calls to answer questions. Every number comes from the same
 * service functions the app's screens use, so answers match the app. Results are kept small
 * (free Groq keys have low token limits) and leave out phone numbers and addresses.
 */

export const TOOL_SPECS: ToolSpec[] = [
  ...MORE_SPECS,
  {
    name: 'school_overview',
    description:
      "Today's summary: active students, attendance, fee collected today and this month, pending dues, defaulters, open complaints, visitors.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'attendance',
    description:
      'Attendance of one day: totals, each class-section, and names of absent/leave students.',
    parameters: {
      type: 'object',
      properties: {
        date: str('YYYY-MM-DD; leave empty for today'),
        class: str('Optional class or section, e.g. "Class 5", "5-A", "Nursery"'),
      },
    },
  },
  {
    name: 'fee_collection',
    description: 'Fee received between two dates (inclusive), by payment method.',
    parameters: {
      type: 'object',
      properties: { from: str('YYYY-MM-DD'), to: str('YYYY-MM-DD') },
      required: ['from', 'to'],
    },
  },
  {
    name: 'defaulters',
    description:
      'Students with overdue fees of all months together, biggest dues first (for one month use fee_month).',
    parameters: {
      type: 'object',
      properties: {
        class: str('Optional class or section'),
        limit: { type: 'integer', description: 'How many to list (default 10, max 30)' },
        previousSessions: { type: 'boolean', description: 'true = old dues of earlier sessions' },
      },
    },
  },
  {
    name: 'find_students',
    description:
      'Find or list students by name, father name, admission no. or class: class, roll no., status, dues. For one student in detail use student_details.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Name, father name or admission no. (may be empty when class is given)'),
        class: str('Optional class or section'),
        limit: { type: 'integer', description: 'How many to list (default 10, max 40)' },
      },
    },
  },
  {
    name: 'income_expense',
    description:
      'Income (fee collection + other income), expenses and balance of a month by category, its entries, or a whole year month by month.',
    parameters: {
      type: 'object',
      properties: {
        month: str('YYYY-MM; leave empty for this month'),
        year: str('YYYY for the whole year instead'),
        search: str('Optional: only entries with this word, e.g. "electricity"'),
      },
    },
  },
  {
    name: 'exam_results',
    description:
      "Exams list, or one exam's results: pass/fail counts, top students, or one student's marks.",
    parameters: {
      type: 'object',
      properties: {
        exam: str('Exam name; leave empty to list exams'),
        class: str('Optional class or section'),
        student: str('Optional student name or admission no.'),
      },
    },
  },
];

/** The feature an Admin needs for each tool; tools not listed are for everyone. */
const TOOL_FEATURE: Record<string, AdminFeature[]> = {
  attendance: ['ATTENDANCE'],
  attendance_month: ['ATTENDANCE'],
  fee_collection: ['FEES'],
  defaulters: ['FEES'],
  fee_month: ['FEES'],
  payments: ['FEES'],
  income_expense: ['EXPENSES'],
  exam_results: ['RESULTS'],
  class_tests: ['TESTS'],
  complaints: ['COMPLAINTS'],
  visitors: ['VISITORS'],
  find_students: ['STUDENTS'],
  student_details: ['STUDENTS'],
  student_counts: ['STUDENTS'],
  staff_and_classes: ['TEACHERS', 'SETTINGS'],
};

const mayUse = (user: AuthUser, tool: string) =>
  !Object.hasOwn(TOOL_FEATURE, tool) || TOOL_FEATURE[tool]!.some((f) => hasFeature(user, f));

/** The tools this Admin's features allow. */
export const toolsFor = (user: AuthUser): ToolSpec[] =>
  TOOL_SPECS.filter((tool) => mayUse(user, tool.name));

/* ---------- Tools ---------- */

const limitArg = (args: Args, max: number) =>
  Math.min(Math.max(Math.trunc(Number(args.limit)) || 10, 1), max);

async function schoolOverview(user: AuthUser) {
  const date = todayString();
  const may = (feature: AdminFeature) => hasFeature(user, feature);
  const [d, att, openComplaints, visitorsToday, paymentsToReview] = await Promise.all([
    getDashboard(user),
    may('ATTENDANCE') ? sectionsStatus(user, date) : null,
    Complaint.countDocuments({ status: { $in: ['OPEN', 'IN_PROGRESS'] } }),
    Visitor.countDocuments({
      isDeleted: false,
      visitedAt: { $gte: businessDayStart(date), $lt: businessDayEnd(date) },
    }),
    Payment.countDocuments({ status: 'NEEDS_REVIEW' }),
  ]);
  const marked = (att?.sections ?? []).filter((s) => s.marked);
  const present = marked.reduce((n, s) => n + (s.counts?.present ?? 0) + (s.counts?.late ?? 0), 0);
  return {
    date,
    activeStudents: d.activeStudents,
    ...(att && {
      attendanceToday: {
        day: att.isWorkingDay ? 'working day' : [att.day.type, ...att.day.names].join(': '),
        present,
        absent: att.absent,
        leave: att.leave,
        late: att.late,
        markedStudents: marked.reduce((n, s) => n + (s.counts?.total ?? 0), 0),
        presentPercent: att.presentPercent,
        sectionsMarked: `${att.markedSections} of ${att.totalSections}`,
      },
    }),
    ...(may('FEES') && {
      feeCollectedToday: { amount: d.todayCollection.total, receipts: d.todayCollection.count },
      feeCollectedThisMonth: { amount: d.monthCollection.total, receipts: d.monthCollection.count },
      pendingDuesThisSession: d.totalPending,
      defaulters: d.defaulters,
      paymentsToReview,
    }),
    ...(may('COMPLAINTS') && { openComplaints }),
    ...(may('VISITORS') && { visitorsToday }),
  };
}

async function attendance(user: AuthUser, args: Args) {
  const date = text(args.date) || todayString();
  if (!ymd.safeParse(date).success) return { error: 'date must be YYYY-MM-DD' };
  if (date > todayString()) return { error: 'That date is in the future.' };
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const att = await sectionsStatus(user, date);
  const rows = att.sections.filter(
    (s) =>
      !place || (place.sectionId ? s.sectionId === place.sectionId : s.classId === place.classId),
  );
  const marked = rows.filter((s) => s.marked);
  const sum = (k: 'present' | 'absent' | 'leave' | 'late' | 'total') =>
    marked.reduce((n, s) => n + (s.counts?.[k] ?? 0), 0);

  // Names of students not present (kept short).
  const sheets = await AttendanceSheet.find(
    { date, sectionId: { $in: marked.map((s) => s.sectionId) } },
    { sectionId: 1, entries: 1 },
  ).lean();
  const away = sheets.flatMap((sh) =>
    sh.entries
      .filter((e) => e.status === 'ABSENT' || e.status === 'LEAVE')
      .map((e) => ({ studentId: e.studentId, status: e.status, sectionId: sh.sectionId })),
  );
  const names = new Map(
    (
      await Student.find(
        { _id: { $in: away.slice(0, 40).map((a) => a.studentId) } },
        {
          fullName: 1,
        },
      ).lean()
    ).map((s) => [s._id, s.fullName]),
  );
  const labelOf = new Map(rows.map((s) => [s.sectionId, s.label]));

  return {
    date,
    scope: place?.label ?? 'whole school',
    day: att.isWorkingDay ? 'working day' : [att.day.type, ...att.day.names].join(': '),
    present: sum('present') + sum('late'),
    absent: sum('absent'),
    leave: sum('leave'),
    late: sum('late'),
    markedStudents: sum('total'),
    sectionsMarked: `${marked.length} of ${rows.length}`,
    sections: rows.map((s) => ({
      section: s.label,
      teacher: s.teacher?.fullName ?? null,
      students: s.students,
      ...(s.counts
        ? {
            present: s.counts.present + s.counts.late,
            absent: s.counts.absent,
            leave: s.counts.leave,
            percent: s.percent,
          }
        : { marked: false }),
    })),
    notPresent: away.slice(0, 40).map((a) => ({
      name: names.get(a.studentId) ?? 'Unknown',
      section: labelOf.get(a.sectionId) ?? '',
      status: a.status,
    })),
    ...(away.length > 40 && { moreNotPresent: away.length - 40 }),
  };
}

async function feeCollection(args: Args) {
  const from = text(args.from) || todayString();
  const to = text(args.to) || from;
  if (!ymd.safeParse(from).success || !ymd.safeParse(to).success) {
    return { error: 'from and to must be YYYY-MM-DD' };
  }
  if (from > to) return { error: 'from must not be after to' };
  const s = await collectionSummary({
    paidAt: { $gte: businessDayStart(from), $lt: businessDayEnd(to) },
  });
  return { from, to, total: s.total, receipts: s.count, byMethod: s.byMethod };
}

async function defaulterList(args: Args) {
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const limit = limitArg(args, 30);
  if (args.previousSessions === true) {
    const old = await previousSessionDues({});
    return {
      sessions: old.sessions.map((s) => s.name),
      students: old.students.length,
      totalDues: old.totalAmount,
      top: old.students.slice(0, limit).map((s) => ({
        name: s.fullName,
        admissionNo: formatAdmissionNo(s.admissionNo),
        dues: s.amount,
      })),
    };
  }
  const r = await defaulters({
    minMonths: 1,
    ...placeFilter(place),
  });
  const labels = new Map((await activeSections()).map((s) => [s.sectionId, s.label]));
  return {
    scope: place?.label ?? 'whole school',
    students: r.students.length,
    totalOverdue: r.totalAmount,
    top: r.students.slice(0, limit).map((s) => ({
      name: s.fullName,
      father: s.fatherName,
      admissionNo: formatAdmissionNo(s.admissionNo),
      section: labels.get(s.current.sectionId) ?? '',
      overdue: s.amount,
      months: s.monthsCount,
    })),
  };
}

async function findStudents(user: AuthUser, args: Args) {
  const q = text(args.query);
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  if (!q && !place) return { error: 'Give a name, admission no. or class.' };
  const limit = limitArg(args, 40);
  const search = { page: 1, sort: 'admissionNo', ...(q && { q }), ...placeFilter(place) };
  // Current students first; a name search then goes on with those who left.
  const current = await listStudents(user, { ...search, limit, status: 'ACTIVE' });
  const others = q
    ? await Promise.all(
        (['WITHDRAWN', 'GRADUATED'] as const).map((status) =>
          listStudents(user, { ...search, limit, status }),
        ),
      )
    : [];
  const pages = [current, ...others];
  const found = pages.reduce((n, p) => n + p.total, 0);
  const items = pages.flatMap((p) => p.items).slice(0, limit);
  const labels = new Map((await activeSections()).map((s) => [s.sectionId, s.label]));
  return {
    found,
    currentStudents: current.total,
    students: items.map((s) => ({
      name: s.fullName,
      father: s.guardian?.fatherName ?? '',
      admissionNo: formatAdmissionNo(s.admissionNo),
      section: labels.get(s.current?.sectionId ?? '') ?? '',
      rollNo: s.current?.rollNo ?? null,
      status: s.status,
      currentDues: s.currentDues,
    })),
    ...(found > items.length && { note: `Only ${items.length} of ${found} are listed.` }),
  };
}

async function incomeExpense(args: Args) {
  const year = text(args.year);
  if (year) {
    if (!/^20\d{2}$/.test(year)) return { error: 'year must be YYYY' };
    const y = await yearSummary(Number(year));
    return { year, months: y.months.filter((m) => m.income || m.expense), totals: y.totals };
  }
  const month = text(args.month) || todayString().slice(0, 7);
  if (!ym.safeParse(month).success) return { error: 'month must be YYYY-MM' };
  const m = await monthEntries(month);
  const search = text(args.search).toLowerCase();
  const entries = m.entries.filter((e) =>
    `${e.category} ${e.comment}`.toLowerCase().includes(search),
  );
  return {
    month,
    totalIncome: m.totals.income,
    feeCollection: m.totals.feeIncome,
    otherIncome: m.totals.income - m.totals.feeIncome,
    totalExpense: m.totals.expense,
    balance: m.totals.balance,
    byCategory: m.byCategory.slice(0, 15).map((c) => ({
      type: c.type,
      category: c.category,
      amount: c.amount,
    })),
    ...(search && { search, searchTotal: entries.reduce((n, e) => n + e.amount, 0) }),
    entries: entries.slice(0, 12).map((e) => ({
      date: todayString(e.at),
      type: e.type,
      category: e.category || 'General',
      amount: e.amount,
      comment: e.comment.slice(0, 80) || undefined,
    })),
    ...(entries.length > 12 && { note: `Only 12 of ${entries.length} entries are listed.` }),
  };
}

async function examResultTool(user: AuthUser, args: Args) {
  const exams = await Exam.find(
    { isDeleted: false },
    { name: 1, status: 1, startDate: 1, classIds: 1 },
  )
    .sort({ startDate: -1 })
    .limit(30)
    .lean();
  const name = text(args.exam).toLowerCase();
  if (!name) {
    return {
      exams: exams.map((e) => ({
        name: e.name,
        status: e.status,
        start: e.startDate.toISOString().slice(0, 10),
      })),
    };
  }
  const exam =
    exams.find((e) => e.name.toLowerCase() === name) ??
    exams.find((e) => e.name.toLowerCase().includes(name));
  if (!exam)
    return { error: `No exam called "${text(args.exam)}".`, exams: exams.map((e) => e.name) };
  const where = await placeArg(args);
  if ('error' in where) return where;
  const { place } = where;
  const r = await examResults(user, exam._id, {
    ...placeFilter(place),
  });
  const base = {
    exam: exam.name,
    status: exam.status,
    published: r.published,
    ...(!r.published && { note: 'Not published yet: these are draft results.' }),
  };
  const who = text(args.student).toLowerCase();
  if (who) {
    const hits = r.results.filter(
      (s) =>
        s.studentName.toLowerCase().includes(who) ||
        formatAdmissionNo(s.admissionNo).toLowerCase() === who ||
        String(s.admissionNo) === who.replace(/\D/g, ''),
    );
    return {
      ...base,
      students: hits.slice(0, 3).map((s) => ({
        name: s.studentName,
        class: `${s.className}-${s.sectionName}`,
        obtained: s.obtainedMarks,
        total: s.totalMarks,
        percentage: s.percentage,
        grade: s.grade,
        result: s.result,
        classPosition: s.classPosition,
        subjects: s.subjects.map((x) => ({
          subject: x.name,
          marks: x.status === 'ENTERED' ? `${x.obtained}/${x.totalMarks}` : x.status,
          grade: x.grade,
        })),
      })),
    };
  }
  const passed = r.results.filter((s) => s.result === 'PASS').length;
  const top = [...r.results]
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 5)
    .map((s) => ({
      name: s.studentName,
      class: `${s.className}-${s.sectionName}`,
      percentage: s.percentage,
      grade: s.grade,
    }));
  return {
    ...base,
    scope: place?.label ?? 'all classes',
    students: r.results.length,
    passed,
    failed: r.results.length - passed,
    top,
  };
}

/** Runs one tool. Bad input comes back as `{ error }` so the model can correct itself. */
export async function runTool(user: AuthUser, name: string, args: Args): Promise<unknown> {
  // The model is only offered allowed tools, but it may still name another one.
  if (!mayUse(user, name)) {
    return { error: 'This user has no permission for this data. Tell them so.' };
  }
  switch (name) {
    case 'school_overview':
      return schoolOverview(user);
    case 'attendance':
      return attendance(user, args);
    case 'fee_collection':
      return feeCollection(args);
    case 'defaulters':
      return defaulterList(args);
    case 'find_students':
      return findStudents(user, args);
    case 'income_expense':
      return incomeExpense(args);
    case 'exam_results':
      return examResultTool(user, args);
    default:
      return Object.hasOwn(MORE_TOOLS, name)
        ? MORE_TOOLS[name]!(user, args)
        : { error: `Unknown tool ${name}` };
  }
}
