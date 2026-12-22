import { z } from 'zod';
import type { AuthUser } from '../../common/middleware/auth.js';
import { businessDayEnd, businessDayStart, todayString } from '../../common/utils/dates.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { AttendanceSheet } from '../attendance/attendance.model.js';
import { sectionsStatus } from '../attendance/attendance.reports.js';
import { SchoolClass } from '../classes/classes.model.js';
import { getDashboard } from '../dashboard/dashboard.service.js';
import { monthEntries } from '../expenses/expenses.service.js';
import { collectionSummary } from '../reports/collection.js';
import { defaulters } from '../reports/reports.service.js';
import { Exam } from '../results/results.models.js';
import { examResults } from '../results/results.service.js';
import { Student } from '../students/students.model.js';
import { listStudents } from '../students/students.service.js';
import { activeSections } from '../users/users.service.js';

/*
 * Read-only tools the assistant calls to answer questions. Every number comes from the same
 * service functions the app's screens use, so answers match the app. Results are kept small
 * (free Groq keys have low token limits) and leave out phone numbers and addresses.
 */

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const str = (description: string) => ({ type: 'string', description });

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'school_overview',
    description:
      "Today's summary: active students, today's attendance, fee collected today and this month, pending dues, defaulters.",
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
    description: 'Students with overdue fees this session, biggest dues first.',
    parameters: {
      type: 'object',
      properties: {
        class: str('Optional class or section'),
        limit: { type: 'integer', description: 'How many to list (default 10, max 30)' },
      },
    },
  },
  {
    name: 'find_students',
    description:
      'Find students by name, father name or admission number; gives class, status and current dues. Also counts students of a class.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Name, father name or admission no. (may be empty when class is given)'),
        class: str('Optional class or section'),
      },
    },
  },
  {
    name: 'income_expense',
    description:
      'Income (fee collection + other income), expenses and balance of a month, by category.',
    parameters: {
      type: 'object',
      properties: { month: str('YYYY-MM; leave empty for this month') },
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

type Args = Record<string, unknown>;

const ymd = z.iso.date();
const ym = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/* ---------- Class / section names ---------- */

interface Place {
  label: string;
  classId: string;
  sectionId?: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bclass\b|\bgrade\b|\bsection\b/g, '')
    .replace(/[\s_-]+/g, '');

/** "Class 5", "5-A", "5a", "Nursery A" → a class or one of its sections. */
async function findPlace(name: string): Promise<Place | null> {
  const wanted = norm(name);
  if (!wanted) return null;
  const classes = await SchoolClass.find({ isActive: true }, { name: 1, shortName: 1, sections: 1 })
    .sort({ sortOrder: 1 })
    .lean();
  for (const c of classes) {
    const names = [c.name, c.shortName].filter(Boolean).map((n) => norm(n as string));
    if (names.includes(wanted)) return { label: c.name, classId: c._id };
    for (const s of c.sections.filter((x) => x.isActive)) {
      if (names.some((n) => n + norm(s.name) === wanted)) {
        return { label: `${c.name}-${s.name}`, classId: c._id, sectionId: s._id };
      }
    }
  }
  return null;
}

const notFound = (name: string) => ({
  error: `No class or section called "${name}". Ask the user to check the class name.`,
});

/* ---------- Tools ---------- */

async function schoolOverview(user: AuthUser) {
  const date = todayString();
  const [d, att] = await Promise.all([getDashboard(user), sectionsStatus(user, date)]);
  const marked = att.sections.filter((s) => s.marked);
  const present = marked.reduce((n, s) => n + (s.counts?.present ?? 0) + (s.counts?.late ?? 0), 0);
  return {
    date,
    activeStudents: d.activeStudents,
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
    feeCollectedToday: { amount: d.todayCollection.total, receipts: d.todayCollection.count },
    feeCollectedThisMonth: { amount: d.monthCollection.total, receipts: d.monthCollection.count },
    pendingDuesThisSession: d.totalPending,
    defaulters: d.defaulters,
  };
}

async function attendance(user: AuthUser, args: Args) {
  const date = text(args.date) || todayString();
  if (!ymd.safeParse(date).success) return { error: 'date must be YYYY-MM-DD' };
  if (date > todayString()) return { error: 'That date is in the future.' };
  let place: Place | null = null;
  if (text(args.class)) {
    place = await findPlace(text(args.class));
    if (!place) return notFound(text(args.class));
  }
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
  let place: Place | null = null;
  if (text(args.class)) {
    place = await findPlace(text(args.class));
    if (!place) return notFound(text(args.class));
  }
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
  const r = await defaulters({
    minMonths: 1,
    ...(place && (place.sectionId ? { sectionId: place.sectionId } : { classId: place.classId })),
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
  let place: Place | null = null;
  if (text(args.class)) {
    place = await findPlace(text(args.class));
    if (!place) return notFound(text(args.class));
  }
  if (!q && !place) return { error: 'Give a name, admission no. or class.' };
  const page = await listStudents(user, {
    page: 1,
    limit: 10,
    sort: 'admissionNo',
    ...(q && { q }),
    ...(place && (place.sectionId ? { sectionId: place.sectionId } : { classId: place.classId })),
    ...(!q && { status: 'ACTIVE' as const }),
  });
  const labels = new Map((await activeSections()).map((s) => [s.sectionId, s.label]));
  return {
    found: page.total,
    students: page.items.map((s) => ({
      name: s.fullName,
      father: s.guardian?.fatherName ?? '',
      admissionNo: formatAdmissionNo(s.admissionNo),
      section: labels.get(s.current?.sectionId ?? '') ?? '',
      rollNo: s.current?.rollNo ?? null,
      status: s.status,
      currentDues: s.currentDues,
    })),
    ...(page.total > 10 && { note: `Only the first 10 of ${page.total} are listed.` }),
  };
}

async function incomeExpense(args: Args) {
  const month = text(args.month) || todayString().slice(0, 7);
  if (!ym.safeParse(month).success) return { error: 'month must be YYYY-MM' };
  const m = await monthEntries(month);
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
  };
}

async function examResultTool(user: AuthUser, args: Args) {
  const exams = await Exam.find({}, { name: 1, status: 1, startDate: 1, classIds: 1 })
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
  let place: Place | null = null;
  if (text(args.class)) {
    place = await findPlace(text(args.class));
    if (!place) return notFound(text(args.class));
  }
  const r = await examResults(user, exam._id, {
    ...(place && (place.sectionId ? { sectionId: place.sectionId } : { classId: place.classId })),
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
      return { error: `Unknown tool ${name}` };
  }
}
