/*
 * RESULT ENGINE: every result number in the school comes from here.
 *
 * This one file is used unchanged by the server (backend: src/modules/results/results.engine.ts)
 * and by the app (AlMahdiApp: src/results/engine.ts). Keep the two copies identical: it has
 * no imports, no database and no React. results.fixtures.json (also in both projects) holds a
 * worked example with the expected output; each project tests its copy against it.
 *
 * Marks are kept in tenths (78.5 -> 785) so adding never has floating-point errors. A
 * percentage is rounded half-up to 2 decimals for display; grades and positions compare the
 * exact (unrounded) fractions.
 */

export type MarkStatus = 'ENTERED' | 'ABSENT' | 'EXEMPT';
export type ResultVerdict = 'PASS' | 'FAIL' | 'ABSENT';

export interface GradeBand {
  grade: string;
  /** Lowest percentage for this grade (inclusive). The band with the lowest minimum is the fail grade. */
  minPercent: number;
  remark: string;
}

export const DEFAULT_GRADE_SCALE: GradeBand[] = [
  { grade: 'A+', minPercent: 80, remark: 'Outstanding' },
  { grade: 'A', minPercent: 70, remark: 'Excellent' },
  { grade: 'B', minPercent: 60, remark: 'Very Good' },
  { grade: 'C', minPercent: 50, remark: 'Good' },
  { grade: 'D', minPercent: 40, remark: 'Satisfactory' },
  { grade: 'E', minPercent: 33, remark: 'Pass' },
  { grade: 'F', minPercent: 0, remark: 'Fail' },
];

/** One subject of a class in an exam (from the exam's subjectsSnapshot). */
export interface SubjectConfig {
  subjectId: string;
  name: string;
  nameUrdu?: string | null;
  totalMarks: number;
  passMarks: number;
  /** false: shown on the card but not part of total, percentage, pass or position. */
  countInTotal: boolean;
  order: number;
}

export interface MarkInput {
  studentId: string;
  subjectId: string;
  status: MarkStatus;
  /** Only for ENTERED; .0 or .5 steps. */
  obtained: number | null;
}

export interface SubjectResult {
  subjectId: string;
  name: string;
  nameUrdu: string | null;
  totalMarks: number;
  passMarks: number;
  countInTotal: boolean;
  /** null: nothing entered yet (only possible before publishing). */
  status: MarkStatus | null;
  obtained: number | null;
  percentage: number | null;
  /** '-' for exempt or not entered. */
  grade: string;
  failed: boolean;
}

export interface StudentResultCore {
  subjects: SubjectResult[];
  totalMarks: number;
  obtainedMarks: number;
  percentage: number;
  grade: string;
  /** The grade's remark (Outstanding … Fail). */
  remark: string;
  result: ResultVerdict;
  failedSubjectIds: string[];
  absentSubjectIds: string[];
  /** Subjects with no status yet. Publishing needs this to be empty for every student. */
  missingSubjectIds: string[];
}

export interface ResultStudent {
  studentId: string;
  studentName: string;
  fatherName: string;
  admissionNo: number;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  rollNo: number | null;
}

export interface StudentNote {
  studentId: string;
  character?: string;
  remarks?: string;
  regularity?: string;
  /** Indicator name -> rating (GOOD, SATISFACTORY, NEEDS_IMPROVEMENT). */
  indicators?: Record<string, string>;
}

export interface ResultRules {
  positionsForPassedOnly: boolean;
}

export interface ExamStudentResult extends ResultStudent, StudentResultCore {
  classPosition: number | null;
  sectionPosition: number | null;
  character: string;
  remarks: string;
  regularity: string;
  indicators: Record<string, string>;
  /** Every subject has a status (ENTERED, ABSENT or EXEMPT). */
  complete: boolean;
}

/* ---------- Numbers ---------- */

const tenths = (value: number): number => Math.round(value * 10);

/** Integer division rounded half-up (both numbers >= 0, den > 0). */
const halfUp = (num: number, den: number): number => Math.floor((2 * num + den) / (2 * den));

/** obtained/total x 100, rounded half-up to 2 decimals (both in tenths). */
export const percentOf = (obtained10: number, total10: number): number =>
  total10 > 0 ? halfUp(obtained10 * 10000, total10) / 100 : 0;

/** Is obtained/total x 100 at least `minPercent`? Exact, no rounding. */
const atLeast = (obtained10: number, total10: number, minPercent: number): boolean =>
  obtained10 * 10000 >= Math.round(minPercent * 100) * total10;

const bands = (scale: GradeBand[]): GradeBand[] =>
  [...scale].sort((a, b) => b.minPercent - a.minPercent);

/** The lowest grade of the scale (F by default): used for every failed subject or student. */
export const failBand = (scale: GradeBand[]): GradeBand =>
  bands(scale).at(-1) ?? { grade: 'F', minPercent: 0, remark: 'Fail' };

export function gradeOf(obtained10: number, total10: number, scale: GradeBand[]): GradeBand {
  if (total10 <= 0) return failBand(scale);
  return bands(scale).find((b) => atLeast(obtained10, total10, b.minPercent)) ?? failBand(scale);
}

export const remarkOf = (grade: string, scale: GradeBand[]): string =>
  scale.find((b) => b.grade === grade)?.remark ?? '';

export type MarkCheck = 'OK' | 'INVALID_MARKS' | 'MARKS_EXCEED_TOTAL';

/** Marks are whole or .5, never negative, never above the total. */
export function checkMark(obtained: number, totalMarks: number): MarkCheck {
  if (!Number.isFinite(obtained) || obtained < 0) return 'INVALID_MARKS';
  if (Math.abs(obtained * 2 - Math.round(obtained * 2)) > 1e-9) return 'INVALID_MARKS';
  if (tenths(obtained) > tenths(totalMarks)) return 'MARKS_EXCEED_TOTAL';
  return 'OK';
}

/** Default pass marks: a percentage of the total, rounded up to a whole number. */
export const defaultPassMarks = (totalMarks: number, passPercent: number): number =>
  Math.ceil((Math.round(totalMarks * 100) * Math.round(passPercent * 100)) / 1000000 - 1e-9);

/* ---------- One student ---------- */

export function computeStudentResult(
  subjects: SubjectConfig[],
  marks: Pick<MarkInput, 'subjectId' | 'status' | 'obtained'>[],
  scale: GradeBand[],
): StudentResultCore {
  const fail = failBand(scale);
  const bySubject = new Map(marks.map((m) => [m.subjectId, m]));
  const ordered = [...subjects].sort((a, b) => a.order - b.order);

  let total10 = 0;
  let obtained10 = 0;
  let attempts = 0;
  let absences = 0;
  let anyFailed = false;
  const failedSubjectIds: string[] = [];
  const absentSubjectIds: string[] = [];
  const missingSubjectIds: string[] = [];

  const rows = ordered.map((s): SubjectResult => {
    const mark = bySubject.get(s.subjectId);
    const base = {
      subjectId: s.subjectId,
      name: s.name,
      nameUrdu: s.nameUrdu ?? null,
      totalMarks: s.totalMarks,
      passMarks: s.passMarks,
      countInTotal: s.countInTotal,
    };
    const t10 = tenths(s.totalMarks);
    if (!mark) {
      missingSubjectIds.push(s.subjectId);
      return { ...base, status: null, obtained: null, percentage: null, grade: '-', failed: false };
    }
    if (mark.status === 'EXEMPT') {
      return {
        ...base,
        status: 'EXEMPT',
        obtained: null,
        percentage: null,
        grade: '-',
        failed: false,
      };
    }
    if (mark.status === 'ABSENT') {
      if (s.countInTotal) {
        total10 += t10;
        attempts += 1;
        absences += 1;
        anyFailed = true;
        failedSubjectIds.push(s.subjectId);
        absentSubjectIds.push(s.subjectId);
      }
      return {
        ...base,
        status: 'ABSENT',
        obtained: null,
        percentage: null,
        grade: fail.grade,
        failed: true,
      };
    }
    const o10 = tenths(mark.obtained ?? 0);
    const failed = o10 < tenths(s.passMarks);
    if (s.countInTotal) {
      total10 += t10;
      obtained10 += o10;
      attempts += 1;
      if (failed) {
        anyFailed = true;
        failedSubjectIds.push(s.subjectId);
      }
    }
    return {
      ...base,
      status: 'ENTERED',
      obtained: o10 / 10,
      percentage: percentOf(o10, t10),
      // A subject below its own pass marks is F, whatever the percentage says.
      grade: failed ? fail.grade : gradeOf(o10, t10, scale).grade,
      failed,
    };
  });

  // Absent in every counting paper (or nothing to count): ABSENT. Any failed or absent: FAIL.
  const result: ResultVerdict =
    attempts === 0 || absences === attempts ? 'ABSENT' : anyFailed ? 'FAIL' : 'PASS';
  const grade = result === 'PASS' ? gradeOf(obtained10, total10, scale).grade : fail.grade;
  return {
    subjects: rows,
    totalMarks: total10 / 10,
    obtainedMarks: obtained10 / 10,
    percentage: percentOf(obtained10, total10),
    grade,
    remark: remarkOf(grade, scale),
    result,
    failedSubjectIds,
    absentSubjectIds,
    missingSubjectIds,
  };
}

/* ---------- A whole exam ---------- */

export interface ExamInput {
  students: ResultStudent[];
  /** classId -> the subjects of that class. */
  subjectsByClass: Record<string, SubjectConfig[]>;
  marks: MarkInput[];
  notes: StudentNote[];
  rules: ResultRules;
  gradeScale: GradeBand[];
}

/** a before b when a's percentage is higher (exact comparison of the fractions). */
const compareShare = (a: StudentResultCore, b: StudentResultCore): number =>
  tenths(b.obtainedMarks) * tenths(a.totalMarks) - tenths(a.obtainedMarks) * tenths(b.totalMarks);

/** Competition ranking: ties share a position and the next one is skipped (1, 2, 2, 4). */
function rank<T extends StudentResultCore>(items: T[]): Map<T, number> {
  const sorted = [...items].sort(compareShare);
  const positions = new Map<T, number>();
  sorted.forEach((item, index) => {
    const previous = sorted[index - 1];
    positions.set(
      item,
      previous && compareShare(previous, item) === 0 ? positions.get(previous)! : index + 1,
    );
  });
  return positions;
}

/** Results for every student, with class and section positions. Keeps the students' order. */
export function computeExamResults(input: ExamInput): ExamStudentResult[] {
  const marksByStudent = new Map<string, MarkInput[]>();
  for (const mark of input.marks) {
    const list = marksByStudent.get(mark.studentId) ?? [];
    list.push(mark);
    marksByStudent.set(mark.studentId, list);
  }
  const notes = new Map(input.notes.map((n) => [n.studentId, n]));

  const results: ExamStudentResult[] = input.students.map((student) => {
    const core = computeStudentResult(
      input.subjectsByClass[student.classId] ?? [],
      marksByStudent.get(student.studentId) ?? [],
      input.gradeScale,
    );
    const note = notes.get(student.studentId);
    return {
      ...student,
      ...core,
      classPosition: null,
      sectionPosition: null,
      character: note?.character ?? '',
      remarks: note?.remarks ?? '',
      regularity: note?.regularity ?? '',
      indicators: note?.indicators ?? {},
      complete: core.missingSubjectIds.length === 0,
    };
  });

  const eligible = results.filter(
    (r) =>
      r.complete &&
      (input.rules.positionsForPassedOnly ? r.result === 'PASS' : r.result !== 'ABSENT'),
  );
  const groups = (key: (r: ExamStudentResult) => string) => {
    const map = new Map<string, ExamStudentResult[]>();
    for (const r of eligible) map.set(key(r), [...(map.get(key(r)) ?? []), r]);
    return [...map.values()];
  };
  for (const group of groups((r) => r.classId)) {
    rank(group).forEach((position, r) => (r.classPosition = position));
  }
  for (const group of groups((r) => r.sectionId)) {
    rank(group).forEach((position, r) => (r.sectionPosition = position));
  }
  return results;
}

/* ---------- Reports ---------- */

export type ReportType =
  'class-wise' | 'subject-wise' | 'gazette' | 'failed' | 'absent' | 'statistics';

export const REPORT_TYPES: ReportType[] = [
  'class-wise',
  'subject-wise',
  'gazette',
  'failed',
  'absent',
  'statistics',
];

export interface ReportOptions {
  /** The class's subjects in order (from the exam snapshot). */
  subjects: SubjectConfig[];
  gradeScale: GradeBand[];
  classId?: string;
  sectionId?: string;
  subjectId?: string;
  sortBy?: 'roll' | 'position';
}

export interface Summary {
  students: number;
  appeared: number;
  passed: number;
  failed: number;
  absent: number;
  passPercent: number;
  averagePercent: number;
}

export interface SubjectSummary {
  subjectId: string;
  name: string;
  totalMarks: number;
  appeared: number;
  absent: number;
  passed: number;
  failed: number;
  passPercent: number;
  highest: number | null;
  highestNames: string[];
  lowest: number | null;
  lowestNames: string[];
  average: number | null;
  gradeCounts: { grade: string; count: number }[];
}

export interface SubjectRow {
  studentId: string;
  rollNo: number | null;
  studentName: string;
  sectionName: string;
  status: MarkStatus | null;
  obtained: number | null;
  percentage: number | null;
  grade: string;
  verdict: 'PASS' | 'FAIL' | 'ABSENT' | 'EXEMPT' | 'PENDING';
}

export interface FailedRow {
  result: ExamStudentResult;
  subjects: {
    subjectId: string;
    name: string;
    obtained: number | null;
    totalMarks: number;
    absent: boolean;
  }[];
}

export type Report =
  | { type: 'class-wise'; rows: ExamStudentResult[]; subjects: SubjectConfig[]; summary: Summary }
  | {
      type: 'subject-wise';
      subject: SubjectConfig | null;
      rows: SubjectRow[];
      summary: SubjectSummary | null;
      allSubjects: SubjectSummary[];
    }
  | {
      type: 'gazette';
      subjects: SubjectConfig[];
      sections: {
        sectionId: string;
        sectionName: string;
        rows: ExamStudentResult[];
        summary: Summary;
      }[];
      summary: Summary;
    }
  | { type: 'failed'; rows: FailedRow[]; count: number }
  | { type: 'absent'; all: ExamStudentResult[]; some: FailedRow[]; count: number }
  | {
      type: 'statistics';
      summary: Summary;
      gradeCounts: { grade: string; count: number }[];
      subjects: SubjectSummary[];
      sections: {
        sectionId: string;
        sectionName: string;
        appeared: number;
        passed: number;
        passPercent: number;
        averagePercent: number;
      }[];
      top: {
        studentId: string;
        studentName: string;
        sectionName: string;
        percentage: number;
        position: number | null;
      }[];
    };

const byRoll = (a: ExamStudentResult, b: ExamStudentResult) =>
  (a.rollNo ?? Infinity) - (b.rollNo ?? Infinity) || a.studentName.localeCompare(b.studentName);

const byPosition = (a: ExamStudentResult, b: ExamStudentResult) =>
  (a.classPosition ?? Infinity) - (b.classPosition ?? Infinity) || byRoll(a, b);

export function summarize(rows: ExamStudentResult[]): Summary {
  const appeared = rows.filter((r) => r.result !== 'ABSENT');
  const passed = appeared.filter((r) => r.result === 'PASS').length;
  const percentSum = appeared.reduce((sum, r) => sum + Math.round(r.percentage * 100), 0);
  return {
    students: rows.length,
    appeared: appeared.length,
    passed,
    failed: appeared.length - passed,
    absent: rows.length - appeared.length,
    passPercent: appeared.length ? halfUp(passed * 10000, appeared.length) / 100 : 0,
    averagePercent: appeared.length ? halfUp(percentSum, appeared.length) / 100 : 0,
  };
}

function subjectSummary(
  subject: SubjectConfig,
  rows: ExamStudentResult[],
  scale: GradeBand[],
): SubjectSummary {
  const cells = rows
    .map((r) => ({ r, s: r.subjects.find((x) => x.subjectId === subject.subjectId) }))
    .filter((x): x is { r: ExamStudentResult; s: SubjectResult } => !!x.s);
  const entered = cells.filter((x) => x.s.status === 'ENTERED');
  const passed = entered.filter((x) => !x.s.failed).length;
  const values = entered.map((x) => tenths(x.s.obtained ?? 0));
  const max = values.length ? Math.max(...values) : null;
  const min = values.length ? Math.min(...values) : null;
  const sum = values.reduce((a, b) => a + b, 0);
  const counts = new Map<string, number>();
  for (const x of entered) counts.set(x.s.grade, (counts.get(x.s.grade) ?? 0) + 1);
  return {
    subjectId: subject.subjectId,
    name: subject.name,
    totalMarks: subject.totalMarks,
    appeared: entered.length,
    absent: cells.filter((x) => x.s.status === 'ABSENT').length,
    passed,
    failed: entered.length - passed,
    passPercent: entered.length ? halfUp(passed * 10000, entered.length) / 100 : 0,
    highest: max === null ? null : max / 10,
    highestNames: entered
      .filter((x) => tenths(x.s.obtained ?? 0) === max)
      .map((x) => x.r.studentName),
    lowest: min === null ? null : min / 10,
    lowestNames: entered
      .filter((x) => tenths(x.s.obtained ?? 0) === min)
      .map((x) => x.r.studentName),
    average: entered.length ? halfUp(sum * 10, entered.length) / 100 : null,
    gradeCounts: bands(scale).map((b) => ({ grade: b.grade, count: counts.get(b.grade) ?? 0 })),
  };
}

const failedRow = (r: ExamStudentResult, onlyAbsent = false): FailedRow => ({
  result: r,
  subjects: r.subjects
    .filter((s) => s.countInTotal && (onlyAbsent ? s.status === 'ABSENT' : s.failed))
    .map((s) => ({
      subjectId: s.subjectId,
      name: s.name,
      obtained: s.obtained,
      totalMarks: s.totalMarks,
      absent: s.status === 'ABSENT',
    })),
});

/** The data of one report for a class (or one section of it). Pure: the app and server agree. */
export function buildReport(
  type: ReportType,
  results: ExamStudentResult[],
  options: ReportOptions,
): Report {
  const rows = results
    .filter((r) => !options.classId || r.classId === options.classId)
    .filter((r) => !options.sectionId || r.sectionId === options.sectionId);
  const subjects = [...options.subjects].sort((a, b) => a.order - b.order);

  switch (type) {
    case 'class-wise':
      return {
        type,
        rows: [...rows].sort(options.sortBy === 'position' ? byPosition : byRoll),
        subjects,
        summary: summarize(rows),
      };
    case 'subject-wise': {
      const subject = subjects.find((s) => s.subjectId === options.subjectId) ?? null;
      const subjectRows: SubjectRow[] = subject
        ? [...rows].sort(byRoll).map((r) => {
            const s = r.subjects.find((x) => x.subjectId === subject.subjectId);
            return {
              studentId: r.studentId,
              rollNo: r.rollNo,
              studentName: r.studentName,
              sectionName: r.sectionName,
              status: s?.status ?? null,
              obtained: s?.obtained ?? null,
              percentage: s?.percentage ?? null,
              grade: s?.grade ?? '-',
              verdict: !s?.status
                ? 'PENDING'
                : s.status === 'EXEMPT'
                  ? 'EXEMPT'
                  : s.status === 'ABSENT'
                    ? 'ABSENT'
                    : s.failed
                      ? 'FAIL'
                      : 'PASS',
            };
          })
        : [];
      return {
        type,
        subject,
        rows: subjectRows,
        summary: subject ? subjectSummary(subject, rows, options.gradeScale) : null,
        allSubjects: subjects.map((s) => subjectSummary(s, rows, options.gradeScale)),
      };
    }
    case 'gazette': {
      const sectionIds = [...new Set(rows.map((r) => r.sectionId))];
      const sections = sectionIds
        .map((sectionId) => {
          const list = rows.filter((r) => r.sectionId === sectionId).sort(byRoll);
          return {
            sectionId,
            sectionName: list[0]?.sectionName ?? '',
            rows: list,
            summary: summarize(list),
          };
        })
        .sort((a, b) => a.sectionName.localeCompare(b.sectionName));
      return { type, subjects, sections, summary: summarize(rows) };
    }
    case 'failed': {
      const list = [...rows]
        .filter((r) => r.result === 'FAIL')
        .filter((r) => !options.subjectId || r.failedSubjectIds.includes(options.subjectId))
        .sort(byRoll)
        .map((r) => failedRow(r));
      return { type, rows: list, count: list.length };
    }
    case 'absent': {
      const all = [...rows].filter((r) => r.result === 'ABSENT').sort(byRoll);
      const some = [...rows]
        .filter((r) => r.result !== 'ABSENT' && r.absentSubjectIds.length > 0)
        .filter((r) => !options.subjectId || r.absentSubjectIds.includes(options.subjectId))
        .sort(byRoll)
        .map((r) => failedRow(r, true));
      return { type, all, some, count: all.length + some.length };
    }
    case 'statistics': {
      const appeared = rows.filter((r) => r.result !== 'ABSENT');
      const counts = new Map<string, number>();
      for (const r of appeared) counts.set(r.grade, (counts.get(r.grade) ?? 0) + 1);
      const sectionIds = [...new Set(rows.map((r) => r.sectionId))];
      return {
        type,
        summary: summarize(rows),
        gradeCounts: bands(options.gradeScale).map((b) => ({
          grade: b.grade,
          count: counts.get(b.grade) ?? 0,
        })),
        subjects: subjects.map((s) => subjectSummary(s, rows, options.gradeScale)),
        sections: sectionIds
          .map((sectionId) => {
            const list = rows.filter((r) => r.sectionId === sectionId);
            const s = summarize(list);
            return {
              sectionId,
              sectionName: list[0]?.sectionName ?? '',
              appeared: s.appeared,
              passed: s.passed,
              passPercent: s.passPercent,
              averagePercent: s.averagePercent,
            };
          })
          .sort((a, b) => a.sectionName.localeCompare(b.sectionName)),
        top: rows
          .filter((r) => r.classPosition !== null || r.result === 'PASS')
          .sort(byPosition)
          .slice(0, 10)
          .map((r) => ({
            studentId: r.studentId,
            studentName: r.studentName,
            sectionName: r.sectionName,
            percentage: r.percentage,
            position: r.classPosition,
          })),
      };
    }
  }
}

/* ---------- Display ---------- */

/** "78", "78.5", "Abs", "-" (exempt) or "" (not entered). */
export function markText(s: Pick<SubjectResult, 'status' | 'obtained'>): string {
  if (s.status === 'ABSENT') return 'Abs';
  if (s.status === 'EXEMPT') return '-';
  if (s.status !== 'ENTERED' || s.obtained === null) return '';
  return String(s.obtained);
}

/** "82.82" (always two decimals). */
export const percentText = (value: number | null): string =>
  value === null ? '-' : value.toFixed(2);

/** "1st", "2nd", "3rd", "11th", "22nd". */
export function ordinal(position: number | null): string {
  if (position === null) return '-';
  const tens = position % 100;
  const suffix =
    tens >= 11 && tens <= 13
      ? 'th'
      : (({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[position % 10] ?? 'th');
  return `${position}${suffix}`;
}
