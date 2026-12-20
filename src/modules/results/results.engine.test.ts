import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GRADE_SCALE,
  buildReport,
  checkMark,
  computeExamResults,
  computeStudentResult,
  defaultPassMarks,
  gradeOf,
  ordinal,
  percentOf,
  type ExamInput,
  type ReportType,
  type ResultStudent,
  type SubjectConfig,
} from './results.engine.js';
import type * as backendEngine from './results.engine.js';

const scale = DEFAULT_GRADE_SCALE;
const fixturesPath = fileURLToPath(new URL('./results.fixtures.json', import.meta.url));
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  input: ExamInput;
  reports: { type: ReportType; classId?: string; sectionId?: string; subjectId?: string }[];
  expected: { results: unknown; reports: unknown[] };
};
const subjects = fixtures.input.subjectsByClass.c5!;
const marksOf = (studentId: string) =>
  fixtures.input.marks.filter((m) => m.studentId === studentId);

const subject = (id: string, total: number, pass: number, countInTotal = true): SubjectConfig => ({
  subjectId: id,
  name: id,
  totalMarks: total,
  passMarks: pass,
  countInTotal,
  order: 1,
});

describe('result engine', () => {
  it('1. the worked example (Class 5-A, Final Exam)', () => {
    const ali = computeStudentResult(subjects, marksOf('ali'), scale);
    expect(ali).toMatchObject({
      totalMarks: 425,
      obtainedMarks: 352,
      percentage: 82.82,
      grade: 'A+',
      result: 'PASS',
      remark: 'Outstanding',
    });
    const grades = Object.fromEntries(ali.subjects.map((s) => [s.name, [s.percentage, s.grade]]));
    expect(grades).toEqual({
      English: [78, 'A'],
      Urdu: [82, 'A+'],
      Maths: [91, 'A+'],
      Science: [80, 'A+'],
      Islamiat: [82, 'A+'],
      Drawing: [75, 'A'],
    });
    expect(ali.subjects.find((s) => s.name === 'Drawing')).toMatchObject({
      obtained: 15,
      totalMarks: 20,
      countInTotal: false,
    });

    const hamza = computeStudentResult(subjects, marksOf('hamza'), scale);
    expect(hamza).toMatchObject({
      totalMarks: 425,
      obtainedMarks: 183,
      percentage: 43.06,
      grade: 'F',
      result: 'FAIL',
      failedSubjectIds: ['eng', 'mat'],
    });

    const fatima = computeStudentResult(subjects, marksOf('fatima'), scale);
    expect(fatima.result).toBe('FAIL');
    expect(fatima.absentSubjectIds).toEqual(['mat']);
    expect(fatima.subjects.find((s) => s.name === 'Maths')).toMatchObject({
      status: 'ABSENT',
      grade: 'F',
      failed: true,
    });

    const zain = computeStudentResult(subjects, marksOf('zain'), scale);
    expect(zain.result).toBe('ABSENT');

    const all = computeExamResults(fixtures.input);
    expect(all.find((r) => r.studentId === 'hamza')?.classPosition).toBeNull();
    const report = buildReport('absent', all, { subjects, gradeScale: scale });
    expect(report.type === 'absent' && report.all.map((r) => r.studentId)).toEqual(['zain']);
    expect(report.type === 'absent' && report.some.map((r) => r.result.studentId)).toEqual([
      'fatima',
    ]);
    const failed = buildReport('failed', all, { subjects, gradeScale: scale });
    expect(failed.type === 'failed' && failed.rows.map((r) => r.result.studentId)).toEqual([
      'hamza',
      'fatima',
    ]);
    const stats = buildReport('statistics', all, { subjects, gradeScale: scale });
    // Zain was absent in every paper, so the pass percentage counts the other students only.
    expect(stats.type === 'statistics' && stats.summary).toMatchObject({
      students: 5,
      appeared: 4,
      absent: 1,
      passed: 2,
      failed: 2,
      passPercent: 50,
    });
  });

  it('2. rounds the percentage half-up to 2 decimals', () => {
    // 77.5 / 150 = 51.6666… -> 51.67
    const r = computeStudentResult(
      [subject('a', 150, 50)],
      [{ subjectId: 'a', status: 'ENTERED', obtained: 77.5 }],
      scale,
    );
    expect(r.percentage).toBe(51.67);
    // 1 / 8 = 12.5 % exactly; 1 / 16 = 6.25; 1/ 32 = 3.125 -> 3.13 (half-up, not banker's)
    expect(percentOf(10, 320)).toBe(3.13);
    expect(percentOf(10, 80)).toBe(12.5);
  });

  it('3. grade boundaries use the unrounded percentage', () => {
    // 79.99 % -> A, 80 % -> A+, 32.99 % -> F, 33 % -> E
    expect(gradeOf(7999, 10000, scale).grade).toBe('A');
    expect(gradeOf(8000, 10000, scale).grade).toBe('A+');
    expect(gradeOf(3299, 10000, scale).grade).toBe('F');
    expect(gradeOf(3300, 10000, scale).grade).toBe('E');
    // 79.995 % rounds to 80.00 for display but is still an A.
    expect(gradeOf(15999, 20000, scale).grade).toBe('A');
    expect(percentOf(15999, 20000)).toBe(80);
  });

  it('4. a subject below its own pass marks is F even if the scale says E', () => {
    const r = computeStudentResult(
      [subject('sci', 75, 30)],
      [{ subjectId: 'sci', status: 'ENTERED', obtained: 28 }],
      scale,
    );
    expect(r.subjects[0]).toMatchObject({ percentage: 37.33, grade: 'F', failed: true });
    expect(r.result).toBe('FAIL');
    expect(defaultPassMarks(75, 33)).toBe(25);
    expect(defaultPassMarks(100, 33)).toBe(33);
    expect(defaultPassMarks(20, 33)).toBe(7);
    expect(defaultPassMarks(50, 33)).toBe(17);
  });

  it('5. an exempt subject is left out; exempt in everything does not crash', () => {
    const list = [subject('a', 100, 33), subject('b', 100, 33)];
    const r = computeStudentResult(
      list,
      [
        { subjectId: 'a', status: 'ENTERED', obtained: 50 },
        { subjectId: 'b', status: 'EXEMPT', obtained: null },
      ],
      scale,
    );
    expect(r).toMatchObject({ totalMarks: 100, obtainedMarks: 50, percentage: 50, result: 'PASS' });
    expect(r.subjects[1]).toMatchObject({ status: 'EXEMPT', grade: '-' });
    const none = computeStudentResult(
      list,
      list.map((s) => ({ subjectId: s.subjectId, status: 'EXEMPT' as const, obtained: null })),
      scale,
    );
    expect(none).toMatchObject({ totalMarks: 0, percentage: 0, result: 'ABSENT' });
  });

  it('6. positions: ties share a place, the next is skipped, failed get none', () => {
    const one = [subject('a', 100, 33)];
    const student = (id: string, sectionId: string): ResultStudent => ({
      studentId: id,
      studentName: id,
      fatherName: '',
      admissionNo: 1,
      classId: 'c',
      className: 'C',
      sectionId,
      sectionName: sectionId,
      rollNo: null,
    });
    const scores: [string, string, number][] = [
      ['p90', 'A', 90],
      ['p85a', 'A', 85],
      ['p85b', 'B', 85],
      ['p70', 'B', 70],
      ['f20', 'A', 20],
    ];
    const results = computeExamResults({
      students: scores.map(([id, sec]) => student(id, sec)),
      subjectsByClass: { c: one },
      marks: scores.map(([id, , obtained]) => ({
        studentId: id,
        subjectId: 'a',
        status: 'ENTERED',
        obtained,
      })),
      notes: [],
      rules: { positionsForPassedOnly: true },
      gradeScale: scale,
    });
    const at = (id: string) => results.find((r) => r.studentId === id)!;
    expect(scores.map(([id]) => at(id).classPosition)).toEqual([1, 2, 2, 4, null]);
    expect(scores.map(([id]) => at(id).sectionPosition)).toEqual([1, 2, 1, 2, null]);
    expect(ordinal(2)).toBe('2nd');
    expect(ordinal(11)).toBe('11th');
    expect(ordinal(23)).toBe('23rd');
  });

  it('7. decimal marks add up without floating-point errors', () => {
    const r = computeStudentResult(
      [subject('a', 100, 33), subject('b', 100, 33)],
      [
        { subjectId: 'a', status: 'ENTERED', obtained: 78.5 },
        { subjectId: 'b', status: 'ENTERED', obtained: 60.5 },
      ],
      scale,
    );
    expect(r.obtainedMarks).toBe(139);
    expect(0.1 + 0.2).not.toBe(0.3); // the problem being avoided
    const tiny = computeStudentResult(
      [subject('a', 1, 0), subject('b', 1, 0), subject('c', 1, 0)],
      ['a', 'b', 'c'].map((id) => ({ subjectId: id, status: 'ENTERED' as const, obtained: 0.5 })),
      scale,
    );
    expect(tiny.obtainedMarks).toBe(1.5);
    expect(checkMark(78.5, 100)).toBe('OK');
    expect(checkMark(78.3, 100)).toBe('INVALID_MARKS');
    expect(checkMark(-1, 100)).toBe('INVALID_MARKS');
    expect(checkMark(100.5, 100)).toBe('MARKS_EXCEED_TOTAL');
  });

  it('8. a subject not counted in total changes nothing', () => {
    const counted = subjects.filter((s) => s.countInTotal);
    for (const id of ['ali', 'hamza', 'fatima']) {
      const withDrawing = computeStudentResult(subjects, marksOf(id), scale);
      const without = computeStudentResult(counted, marksOf(id), scale);
      const { subjects: _a, ...a } = withDrawing;
      const { subjects: _b, ...b } = without;
      expect(a).toEqual(b);
    }
    // Failing Drawing does not fail the student.
    const lowDrawing = marksOf('ali').map((m) =>
      m.subjectId === 'drw' ? { ...m, obtained: 2 } : m,
    );
    const r = computeStudentResult(subjects, lowDrawing, scale);
    expect(r.result).toBe('PASS');
    expect(r.subjects.find((s) => s.subjectId === 'drw')).toMatchObject({ grade: 'F' });
  });

  it('20. matches the shared fixtures (the same file the app tests)', () => {
    const results = computeExamResults(fixtures.input);
    expect(results).toEqual(fixtures.expected.results);
    const reports = fixtures.reports.map((r) =>
      buildReport(r.type, results, { ...r, subjects, gradeScale: fixtures.input.gradeScale }),
    );
    expect(reports).toEqual(fixtures.expected.reports);
  });

  // The app keeps an identical copy of the engine. When both projects are side by side,
  // run the app's copy on the same fixtures and compare.
  const appEngine = fileURLToPath(
    new URL('../../../../AlMahdiApp/src/results/engine.ts', import.meta.url),
  );
  it.runIf(existsSync(appEngine))(
    '20. the app copy of the engine gives the same output',
    async () => {
      const app = (await import(appEngine)) as typeof backendEngine;
      // The two copies must be the same file, byte for byte.
      expect(readFileSync(appEngine, 'utf8')).toBe(
        readFileSync(fileURLToPath(new URL('./results.engine.ts', import.meta.url)), 'utf8'),
      );
      const results = app.computeExamResults(fixtures.input);
      expect(results).toEqual(computeExamResults(fixtures.input));
      for (const r of fixtures.reports) {
        expect(
          app.buildReport(r.type, results, {
            ...r,
            subjects,
            gradeScale: fixtures.input.gradeScale,
          }),
        ).toEqual(
          buildReport(r.type, results, { ...r, subjects, gradeScale: fixtures.input.gradeScale }),
        );
      }
    },
  );
});
