/*
 * TESTS ENGINE: every number of the Tests module (daily, weekly and monthly tests) comes from here.
 *
 * This one file is used unchanged by the server (backend: src/modules/tests/tests.engine.ts) and
 * by the app (AlMahdiApp: src/schoolTests/engine.ts). Keep the two copies identical: no imports,
 * no database, no React. Each project tests its copy with the same worked examples.
 *
 * Marks are kept in tenths (15.5 -> 155) so sums never have floating-point errors. Percentages
 * are rounded half-up to 2 decimals. There is no pass, fail, grade or position here: a student
 * below 40 percent is only highlighted.
 */

export type TestType = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type TestStatus = 'IN_PROGRESS' | 'SUBMITTED';
export type TestMarkStatus = 'PRESENT' | 'ABSENT';

export const TEST_TYPES: TestType[] = ['DAILY', 'WEEKLY', 'MONTHLY'];
export const MAX_TOTAL_MARKS = 500;
export const LOW_PERCENT = 40;
export const QUICK_TOTALS = [10, 20, 25, 50, 100];

/** The parts of a test the reports use. */
export interface TestInfo {
  _id: string;
  type: TestType;
  status: TestStatus;
  subjectName: string;
  subjectKey: string;
  testDate: string;
  totalMarks: number;
  classId: string;
  sectionId: string | null;
  teacherId: string;
  teacherName?: string;
  topic?: string;
}

/** One student's mark in a test (absent: obtained is null). */
export interface TestMarkInfo {
  testId: string;
  studentId: string;
  studentName: string;
  rollNo: number | null;
  sectionName: string;
  status: TestMarkStatus;
  obtained: number | null;
}

/* ---------- Text ---------- */

/** "  Urdu   Adab " -> "Urdu Adab": the name as shown. */
export const cleanSubjectName = (name: string): string => name.trim().replace(/\s+/g, ' ');

/** "  Urdu " and "urdu" -> "urdu": used for filters and reports. */
export const subjectKeyOf = (name: string): string => cleanSubjectName(name).toLowerCase();

/* ---------- Numbers ---------- */

const tenths = (value: number): number => Math.round(value * 10);

/** Integer division rounded half-up (both numbers >= 0, den > 0). */
const halfUp = (num: number, den: number): number => Math.floor((2 * num + den) / (2 * den));

/** obtained/total x 100, rounded half-up to 2 decimals (both in tenths). */
export const percentOf = (obtained10: number, total10: number): number =>
  total10 > 0 ? halfUp(obtained10 * 10000, total10) / 100 : 0;

/** Below 40 percent: shown in red. Exact, no rounding. */
export const isLow = (obtained: number, totalMarks: number): boolean =>
  tenths(obtained) * 100 < LOW_PERCENT * tenths(totalMarks);

export type TestMarkCheck = 'OK' | 'INVALID_MARKS' | 'MARKS_EXCEED_TOTAL';

/** Whole or half marks, from 0 up to the total. */
export function checkTestMark(obtained: number, totalMarks: number): TestMarkCheck {
  if (!Number.isFinite(obtained) || obtained < 0) return 'INVALID_MARKS';
  if (Math.abs(obtained * 2 - Math.round(obtained * 2)) > 1e-9) return 'INVALID_MARKS';
  if (tenths(obtained) > tenths(totalMarks)) return 'MARKS_EXCEED_TOTAL';
  return 'OK';
}

/** Total marks: a whole number from 1 to 500. */
export const validTotal = (total: number): boolean =>
  Number.isInteger(total) && total >= 1 && total <= MAX_TOTAL_MARKS;

/** "15.5" or "15" as typed; null for anything that is not a number. */
export function parseMarks(text: string): number | null {
  const value = text.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  return Number(value);
}

/** 15 -> "15", 15.5 -> "15.5". */
export const marksText = (value: number): string => String(tenths(value) / 10);

/** 65.6 -> "65.60%". */
export const percentText = (value: number | null): string =>
  value === null ? '—' : `${value.toFixed(2)}%`;

/* ---------- One test ---------- */

export interface TestRow {
  studentId: string;
  studentName: string;
  rollNo: number | null;
  sectionName: string;
  status: TestMarkStatus;
  obtained: number | null;
  percentage: number | null;
  low: boolean;
}

export interface TestSummary {
  present: number;
  absent: number;
  /** Marks or Absent entered. */
  entered: number;
  /** Sum of marks of the students present (null: nobody present). */
  obtainedTotal: number | null;
  average: number | null;
  highest: { obtained: number; names: string[] } | null;
  lowest: { obtained: number; names: string[] } | null;
  rows: TestRow[];
}

const byRoll = (a: TestRow, b: TestRow) =>
  a.sectionName.localeCompare(b.sectionName) ||
  (a.rollNo ?? Number.MAX_SAFE_INTEGER) - (b.rollNo ?? Number.MAX_SAFE_INTEGER) ||
  a.studentName.localeCompare(b.studentName);

/**
 * Present, absent, average (absent students not counted), highest and lowest with names, and
 * one row per student sorted by section and roll number.
 */
export function summarizeTest(
  totalMarks: number,
  marks: Pick<
    TestMarkInfo,
    'studentId' | 'studentName' | 'rollNo' | 'sectionName' | 'status' | 'obtained'
  >[],
): TestSummary {
  const total10 = tenths(totalMarks);
  const rows: TestRow[] = marks
    .map((m) => {
      const present = m.status === 'PRESENT' && m.obtained !== null;
      return {
        studentId: m.studentId,
        studentName: m.studentName,
        rollNo: m.rollNo,
        sectionName: m.sectionName,
        status: present ? ('PRESENT' as const) : ('ABSENT' as const),
        obtained: present ? m.obtained : null,
        percentage: present ? percentOf(tenths(m.obtained!), total10) : null,
        low: present ? isLow(m.obtained!, totalMarks) : false,
      };
    })
    .sort(byRoll);
  const here = rows.filter((r) => r.status === 'PRESENT');
  const sum10 = here.reduce((sum, r) => sum + tenths(r.obtained!), 0);
  const extreme = (pick: (a: number, b: number) => number) => {
    if (here.length === 0) return null;
    const best = here.reduce((m, r) => pick(m, tenths(r.obtained!)), tenths(here[0]!.obtained!));
    return {
      obtained: best / 10,
      names: here.filter((r) => tenths(r.obtained!) === best).map((r) => r.studentName),
    };
  };
  return {
    present: here.length,
    absent: rows.length - here.length,
    entered: rows.length,
    obtainedTotal: here.length ? sum10 / 10 : null,
    average: here.length ? percentOf(sum10, total10 * here.length) : null,
    highest: extreme(Math.max),
    lowest: extreme(Math.min),
    rows,
  };
}

/**
 * Average over several tests: marks obtained / total marks of the tests the student attended.
 * Null when they attended none.
 */
export function averageAcross(
  entries: { totalMarks: number; status: TestMarkStatus; obtained: number | null }[],
): number | null {
  const here = entries.filter((e) => e.status === 'PRESENT' && e.obtained !== null);
  if (here.length === 0) return null;
  const got = here.reduce((sum, e) => sum + tenths(e.obtained!), 0);
  const out = here.reduce((sum, e) => sum + tenths(e.totalMarks), 0);
  return percentOf(got, out);
}

/* ---------- Reports (submitted tests only) ---------- */

export interface TestFilter {
  from?: string;
  to?: string;
  type?: TestType;
  classId?: string;
  sectionId?: string;
  subjectKey?: string;
  teacherId?: string;
  status?: TestStatus;
}

/** Tests matching the filter. A section filter also keeps whole-class tests of that class. */
export function filterTests<T extends TestInfo>(tests: T[], f: TestFilter): T[] {
  return tests.filter(
    (t) =>
      (!f.from || t.testDate.slice(0, 10) >= f.from) &&
      (!f.to || t.testDate.slice(0, 10) <= f.to) &&
      (!f.type || t.type === f.type) &&
      (!f.classId || t.classId === f.classId) &&
      (!f.sectionId || t.sectionId === f.sectionId || t.sectionId === null) &&
      (!f.subjectKey || t.subjectKey === f.subjectKey) &&
      (!f.teacherId || t.teacherId === f.teacherId) &&
      (!f.status || t.status === f.status),
  );
}

const byDate = (a: TestInfo, b: TestInfo) =>
  a.testDate.localeCompare(b.testDate) || a.subjectKey.localeCompare(b.subjectKey);

export interface TestsOverview {
  taken: number;
  inProgress: number;
  average: number | null;
}

/** Tests taken (submitted), still in progress, and the average of every submitted mark. */
export function testsOverview(tests: TestInfo[], marks: TestMarkInfo[]): TestsOverview {
  const submitted = new Map(tests.filter((t) => t.status === 'SUBMITTED').map((t) => [t._id, t]));
  return {
    taken: submitted.size,
    inProgress: tests.filter((t) => t.status === 'IN_PROGRESS').length,
    average: averageAcross(
      marks
        .filter((m) => submitted.has(m.testId))
        .map((m) => ({ ...m, totalMarks: submitted.get(m.testId)!.totalMarks })),
    ),
  };
}

export type ClassCell = number | 'ABS' | '-';

export interface ClassReport {
  columns: Pick<TestInfo, '_id' | 'subjectName' | 'testDate' | 'totalMarks' | 'type'>[];
  rows: {
    studentId: string;
    studentName: string;
    rollNo: number | null;
    sectionName: string;
    cells: ClassCell[];
    average: number | null;
  }[];
}

/**
 * Students down, tests across (oldest first), average last. "ABS" for absent, "-" when the
 * student was not in that test. `students` are the class's students now; anyone with a mark
 * is added too.
 */
export function classReport(
  tests: TestInfo[],
  marks: TestMarkInfo[],
  students: Pick<TestMarkInfo, 'studentId' | 'studentName' | 'rollNo' | 'sectionName'>[],
): ClassReport {
  const columns = tests.filter((t) => t.status === 'SUBMITTED').sort(byDate);
  const ids = new Set(columns.map((t) => t._id));
  const used = marks.filter((m) => ids.has(m.testId));
  const people = new Map(students.map((s) => [s.studentId, s]));
  for (const m of used) if (!people.has(m.studentId)) people.set(m.studentId, m);
  const markOf = new Map(used.map((m) => [`${m.testId}|${m.studentId}`, m]));
  const rows = [...people.values()].map((s) => {
    const mine = columns.map((t) => markOf.get(`${t._id}|${s.studentId}`));
    return {
      studentId: s.studentId,
      studentName: s.studentName,
      rollNo: s.rollNo,
      sectionName: s.sectionName,
      cells: mine.map((m): ClassCell =>
        !m ? '-' : m.status === 'ABSENT' || m.obtained === null ? 'ABS' : m.obtained,
      ),
      average: averageAcross(
        mine.flatMap((m, i) => (m ? [{ ...m, totalMarks: columns[i]!.totalMarks }] : [])),
      ),
    };
  });
  rows.sort(
    (a, b) =>
      a.sectionName.localeCompare(b.sectionName) ||
      (a.rollNo ?? Number.MAX_SAFE_INTEGER) - (b.rollNo ?? Number.MAX_SAFE_INTEGER) ||
      a.studentName.localeCompare(b.studentName),
  );
  return {
    columns: columns.map(({ _id, subjectName, testDate, totalMarks, type }) => ({
      _id,
      subjectName,
      testDate,
      totalMarks,
      type,
    })),
    rows,
  };
}

export interface StudentReport {
  subjects: {
    subjectKey: string;
    subjectName: string;
    tests: {
      testId: string;
      testDate: string;
      type: TestType;
      topic: string;
      totalMarks: number;
      status: TestMarkStatus;
      obtained: number | null;
      percentage: number | null;
    }[];
    average: number | null;
  }[];
  average: number | null;
}

/** One student's submitted tests, grouped by subject, with an average per subject and overall. */
export function studentReport(tests: TestInfo[], marks: TestMarkInfo[]): StudentReport {
  const byId = new Map(tests.filter((t) => t.status === 'SUBMITTED').map((t) => [t._id, t]));
  const mine = marks
    .filter((m) => byId.has(m.testId))
    .map((m) => ({ m, t: byId.get(m.testId)! }))
    .sort((a, b) => byDate(a.t, b.t));
  const groups = new Map<string, typeof mine>();
  for (const item of mine) {
    groups.set(item.t.subjectKey, [...(groups.get(item.t.subjectKey) ?? []), item]);
  }
  const entry = ({ m, t }: (typeof mine)[number]) => ({
    totalMarks: t.totalMarks,
    status: m.status,
    obtained: m.status === 'PRESENT' ? m.obtained : null,
  });
  return {
    subjects: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([subjectKey, items]) => ({
        subjectKey,
        subjectName: items.at(-1)!.t.subjectName,
        tests: items.map(({ m, t }) => {
          const present = m.status === 'PRESENT' && m.obtained !== null;
          return {
            testId: t._id,
            testDate: t.testDate,
            type: t.type,
            topic: t.topic ?? '',
            totalMarks: t.totalMarks,
            status: present ? ('PRESENT' as const) : ('ABSENT' as const),
            obtained: present ? m.obtained : null,
            percentage: present ? percentOf(tenths(m.obtained!), tenths(t.totalMarks)) : null,
          };
        }),
        average: averageAcross(items.map(entry)),
      })),
    average: averageAcross(mine.map(entry)),
  };
}

export interface TeacherRow {
  teacherId: string;
  teacherName: string;
  daily: number;
  weekly: number;
  monthly: number;
  inProgress: number;
  lastTestDate: string | null;
}

/** One row per teacher, including teachers with no tests (who is not taking tests). */
export function teacherReport(
  teachers: { _id: string; fullName: string }[],
  tests: TestInfo[],
): TeacherRow[] {
  return teachers
    .map((teacher) => {
      const own = tests.filter((t) => t.teacherId === teacher._id);
      const count = (type: TestType) => own.filter((t) => t.type === type).length;
      const last =
        own
          .map((t) => t.testDate.slice(0, 10))
          .sort()
          .at(-1) ?? null;
      return {
        teacherId: teacher._id,
        teacherName: teacher.fullName,
        daily: count('DAILY'),
        weekly: count('WEEKLY'),
        monthly: count('MONTHLY'),
        inProgress: own.filter((t) => t.status === 'IN_PROGRESS').length,
        lastTestDate: last,
      };
    })
    .sort(
      (a, b) =>
        (a.lastTestDate ?? '').localeCompare(b.lastTestDate ?? '') ||
        a.teacherName.localeCompare(b.teacherName),
    );
}
