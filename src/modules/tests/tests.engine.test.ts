import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  averageAcross,
  checkTestMark,
  classReport,
  isLow,
  parseMarks,
  percentOf,
  studentReport,
  subjectKeyOf,
  summarizeTest,
  teacherReport,
  testsOverview,
  type TestInfo,
  type TestMarkInfo,
} from './tests.engine.js';

const test = (over: Partial<TestInfo> = {}): TestInfo => ({
  _id: 't1',
  type: 'WEEKLY',
  status: 'SUBMITTED',
  subjectName: 'Urdu',
  subjectKey: 'urdu',
  testDate: '2026-12-23',
  totalMarks: 20,
  classId: 'c4',
  sectionId: 'a',
  teacherId: 'teacher',
  ...over,
});
const mark = (
  studentName: string,
  obtained: number | null,
  over: Partial<TestMarkInfo> = {},
): TestMarkInfo => ({
  testId: 't1',
  studentId: studentName.toLowerCase(),
  studentName,
  rollNo: null,
  sectionName: 'A',
  status: obtained === null ? 'ABSENT' : 'PRESENT',
  obtained,
  ...over,
});

/** Example A: Class 4-A, Urdu, Weekly, total 20. */
const exampleA = [
  mark('Ahmed', 16, { rollNo: 1 }),
  mark('Sana', 20, { rollNo: 2 }),
  mark('Bilal', 7, { rollNo: 3 }),
  mark('Hina', null, { rollNo: 4 }),
  mark('Omar', 9.5, { rollNo: 5 }),
];

describe('tests engine', () => {
  it('1a. example A gives exactly the expected numbers', () => {
    const s = summarizeTest(20, exampleA);
    expect(s).toMatchObject({
      present: 4,
      absent: 1,
      obtainedTotal: 52.5,
      average: 65.63,
      highest: { obtained: 20, names: ['Sana'] },
      lowest: { obtained: 7, names: ['Bilal'] },
    });
    expect(s.rows.map((r) => [r.studentName, r.percentage, r.low])).toEqual([
      ['Ahmed', 80, false],
      ['Sana', 100, false],
      ['Bilal', 35, true],
      ['Hina', null, false],
      ['Omar', 47.5, false],
    ]);
  });

  it('1b. example B: Ahmed over three tests averages 34 / 45', () => {
    expect(
      averageAcross([
        { totalMarks: 20, status: 'PRESENT', obtained: 16 },
        { totalMarks: 25, status: 'PRESENT', obtained: 18 },
        { totalMarks: 10, status: 'ABSENT', obtained: null },
      ]),
    ).toBe(75.56);
  });

  it('2. marks rules: 21 of 20 refused, 15.3 refused, 15.5 and 0 accepted', () => {
    expect(checkTestMark(21, 20)).toBe('MARKS_EXCEED_TOTAL');
    expect(checkTestMark(15.3, 20)).toBe('INVALID_MARKS');
    expect(checkTestMark(-1, 20)).toBe('INVALID_MARKS');
    expect(checkTestMark(15.5, 20)).toBe('OK');
    expect(checkTestMark(0, 20)).toBe('OK');
    expect(checkTestMark(20, 20)).toBe('OK');
    expect(parseMarks('')).toBeNull(); // empty is "not entered", never zero
    expect(parseMarks('0')).toBe(0);
    expect(parseMarks('15,5')).toBe(15.5);
    expect(parseMarks('abc')).toBeNull();
  });

  it('percentages round half-up with no floating-point drift; low is below 40%', () => {
    expect(percentOf(1, 3)).toBe(33.33);
    expect(percentOf(2, 3)).toBe(66.67);
    expect(percentOf(525, 800)).toBe(65.63);
    expect(isLow(7.9, 20)).toBe(true);
    expect(isLow(8, 20)).toBe(false);
  });

  it('4. everyone absent: no average, nothing breaks', () => {
    const s = summarizeTest(20, [mark('Hina', null), mark('Ali', null)]);
    expect(s).toMatchObject({ present: 0, absent: 2, average: null, highest: null, lowest: null });
    expect(averageAcross([{ totalMarks: 20, status: 'ABSENT', obtained: null }])).toBeNull();
  });

  it('5. "Urdu", "urdu" and " Urdu " are one subject', () => {
    expect(new Set(['Urdu', 'urdu', ' Urdu ', 'URDU  '].map(subjectKeyOf))).toEqual(
      new Set(['urdu']),
    );
    expect(subjectKeyOf('  Urdu   Adab ')).toBe('urdu adab');
    expect(subjectKeyOf('اردو')).toBe('اردو');
  });

  it('class, student and teacher reports; tests in progress are left out of averages', () => {
    const tests = [
      test(),
      test({ _id: 't2', totalMarks: 25, subjectName: 'urdu', testDate: '2026-12-24' }),
      test({ _id: 't3', totalMarks: 10, subjectName: 'Maths', subjectKey: 'maths' }),
      test({ _id: 't4', status: 'IN_PROGRESS', testDate: '2026-12-25' }),
    ];
    const marks = [
      ...exampleA,
      mark('Ahmed', 18, { testId: 't2', rollNo: 1 }),
      mark('Ahmed', null, { testId: 't3', rollNo: 1 }),
      mark('Ahmed', 1, { testId: 't4', rollNo: 1 }),
    ];
    const report = classReport(tests, marks, [
      { studentId: 'zara', studentName: 'Zara', rollNo: 9, sectionName: 'A' },
    ]);
    expect(report.columns.map((c) => c._id)).toEqual(['t3', 't1', 't2']);
    const ahmed = report.rows.find((r) => r.studentId === 'ahmed')!;
    expect(ahmed.cells).toEqual(['ABS', 16, 18]);
    expect(ahmed.average).toBe(75.56);
    expect(report.rows.find((r) => r.studentId === 'zara')!.cells).toEqual(['-', '-', '-']);

    const mine = studentReport(
      tests,
      marks.filter((m) => m.studentId === 'ahmed'),
    );
    expect(mine.average).toBe(75.56);
    expect(mine.subjects.map((s) => [s.subjectKey, s.tests.length, s.average])).toEqual([
      ['maths', 1, null],
      ['urdu', 2, 75.56],
    ]);

    // 14. in-progress tests are counted as in progress but never in the average.
    expect(testsOverview(tests, marks)).toEqual({ taken: 3, inProgress: 1, average: 67.14 });

    expect(
      teacherReport(
        [
          { _id: 'teacher', fullName: 'Ayesha' },
          { _id: 'idle', fullName: 'Bashir' },
        ],
        tests,
      ),
    ).toEqual([
      {
        teacherId: 'idle',
        teacherName: 'Bashir',
        daily: 0,
        weekly: 0,
        monthly: 0,
        inProgress: 0,
        lastTestDate: null,
      },
      {
        teacherId: 'teacher',
        teacherName: 'Ayesha',
        daily: 0,
        weekly: 4,
        monthly: 0,
        inProgress: 1,
        lastTestDate: '2026-12-25',
      },
    ]);
  });

  it('the app has an identical copy of this file', () => {
    const here = fileURLToPath(new URL('./tests.engine.ts', import.meta.url));
    const app = fileURLToPath(
      new URL('../../../../AlMahdiApp/src/schoolTests/engine.ts', import.meta.url),
    );
    if (!existsSync(app)) return; // the app is not checked out next to the backend
    expect(readFileSync(app, 'utf8').replace(/\r\n/g, '\n')).toBe(
      readFileSync(here, 'utf8').replace(/\r\n/g, '\n'),
    );
  });
});
