import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  admit,
  asAuthUser,
  collect,
  createUser,
  resetDatabase,
  setupSchool,
} from '../../../test/helpers.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { newId } from '../../common/utils/ids.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { saveSheet } from '../attendance/attendance.service.js';
import { createEvent } from '../calendar/calendar.service.js';
import { Certificate } from '../certificates/certificates.model.js';
import { Complaint } from '../complaints/complaints.model.js';
import { createEntry } from '../expenses/expenses.service.js';
import { Student, type StudentDoc } from '../students/students.model.js';
import { createTest, putMarks, submitTest } from '../tests/tests.service.js';
import { Visitor } from '../visitors/visitors.model.js';
import { Voucher } from '../vouchers/vouchers.model.js';
import { runTool, TOOL_SPECS } from './assistant.tools.js';

// "Today" is Thursday 26 Nov 2026 in Karachi. Only Date is faked.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-26T10:00:00+05:00'));
});
afterAll(() => {
  vi.useRealTimers();
});

/** One school with a little of everything; the tools only read, so all tests share it. */
describe('assistant tools for the rest of the school data', () => {
  let actor: AuthUser;
  let ali: StudentDoc;
  let sara: StudentDoc;

  const run = async (name: string, args: Record<string, unknown> = {}) =>
    (await runTool(actor, name, args)) as Record<string, unknown>;

  beforeAll(async () => {
    await resetDatabase();
    const school = await setupSchool();
    actor = school.actor;
    const ayesha = asAuthUser(
      await createUser({ fullName: 'Ayesha Noor', assignedSectionIds: [school.s5A] }),
    );
    const in5A = { classId: school.class5Id, sectionId: school.s5A };
    ali = await admit(actor, in5A, { rollNo: 1 });
    sara = await admit(actor, in5A, {
      fullName: 'Sara Khan',
      gender: 'FEMALE',
      rollNo: 2,
      admissionDate: '2026-11-10',
      guardian: { fatherName: 'Imran Khan', relation: 'FATHER', phone: '0345-1112244' },
    });
    await admit(
      actor,
      { classId: school.class5Id, sectionId: school.s5B },
      { fullName: 'Bilal Ahmed' },
    );
    // An old student with the same name as Ali, who left this month.
    const old = await admit(actor, { classId: school.class6Id, sectionId: school.s6A });
    await Voucher.deleteMany({ studentId: old._id });
    await Student.updateOne(
      { _id: old._id },
      {
        status: 'WITHDRAWN',
        withdrawal: {
          date: new Date('2026-11-20T00:00:00Z'),
          reason: 'SHIFTED_CITY',
          duesAction: 'COLLECTED',
          duesAtWithdrawal: 0,
          processedBy: actor.id,
        },
      },
    );

    // Fees: each voucher is 7,500 (2,500 + 5,000 admission). Ali paid 3,000, Sara all of it.
    const voucherOf = async (s: StudentDoc) => (await Voucher.findOne({ studentId: s._id }))!._id;
    await collect(actor, 1, ali._id, [{ voucherId: await voucherOf(ali), amount: 3000 }]);
    await collect(ayesha, 1, sara._id, [{ voucherId: await voucherOf(sara), amount: 7500 }]);

    // Attendance of 5-A on two days: Ali absent twice, Sara late once.
    for (const [date, saraStatus] of [
      ['2026-11-25', 'PRESENT'],
      ['2026-11-26', 'LATE'],
    ] as const) {
      await saveSheet(actor, {
        id: newId(),
        sectionId: school.s5A,
        date,
        reason: 'Marked late',
        entries: [
          { studentId: ali._id, status: 'ABSENT' },
          { studentId: sara._id, status: saraStatus },
        ],
      });
    }

    // A Maths test: Ali 15/20, Sara 10/20.
    const { test } = await createTest(ayesha, {
      type: 'WEEKLY',
      classId: school.class5Id,
      sectionId: school.s5A,
      subjectName: 'Maths',
      totalMarks: 20,
      topic: 'Fractions',
    });
    await putMarks(ayesha, test._id, [
      { studentId: ali._id, status: 'PRESENT', obtained: 15 },
      { studentId: sara._id, status: 'PRESENT', obtained: 10 },
    ]);
    await submitTest(ayesha, test._id);

    const complaint = {
      studentId: ali._id,
      ...in5A,
      studentName: 'Ali Raza',
      className: '5-A',
      parentUserId: 'p1',
      parentName: 'Ahmed Raza',
    };
    await Complaint.create([
      {
        ...complaint,
        category: 'TRANSPORT',
        subject: 'Van is late',
        message: 'SECRET-MESSAGE the van came late',
        replies: [
          { byUserId: actor.id, byName: 'Admin', byRole: 'ADMIN', message: 'SECRET-REPLY' },
        ],
      },
      {
        ...complaint,
        category: 'FEES',
        subject: 'Wrong fine',
        message: 'SECRET-MESSAGE fine',
        status: 'RESOLVED',
      },
    ]);
    await Visitor.create({
      visitorName: 'Kamran',
      phone: '0300-9998877',
      relation: 'Uncle',
      studentId: ali._id,
      studentName: 'Ali Raza',
      className: '5-A',
      reason: 'Early leave',
      visitedAt: new Date(),
      createdBy: actor.id,
      createdByName: 'Admin',
    });
    await createEvent(actor, {
      type: 'HOLIDAY',
      name: 'Winter break',
      startDate: '2026-12-25',
      endDate: '2026-12-31',
      confirm: false,
    });
    await createEntry(actor, {
      type: 'EXPENSE',
      amount: 4000,
      category: 'Electricity',
      comment: 'November bill',
    });
    await createEntry(actor, { type: 'EXPENSE', amount: 900, category: 'Tea', comment: '' });
    await Certificate.create({
      certificateNo: 'CC-2026-0001',
      type: 'CC',
      studentId: sara._id,
      issueDate: new Date('2026-11-15T00:00:00Z'),
      issuedBy: actor.id,
      form: {},
      snapshot: { student: { fullName: 'Sara Khan', address: 'House 1, Street 2' } },
    });
  });

  it('gives one student in full, and asks when a name fits several', async () => {
    const byNumber = await run('student_details', { student: formatAdmissionNo(ali.admissionNo) });
    expect(byNumber).toMatchObject({
      name: 'Ali Raza',
      father: 'Ahmed Raza',
      class: 'Class 5-A',
      status: 'ACTIVE',
      dateOfBirth: '2015-05-10',
      fees: {
        generated: 7500,
        paid: 3000,
        balance: 4500,
        latestVouchers: [{ month: '2026-11', total: 7500, paid: 3000, balance: 4500 }],
        latestPayments: [{ date: '2026-11-26', amount: 3000, method: 'CASH' }],
      },
      attendanceMonth: {
        month: '2026-11',
        present: 0,
        absent: 2,
        notPresentOn: ['2026-11-25 ABSENT', '2026-11-26 ABSENT'],
      },
      classTests: { averagePercent: 75, subjects: [{ subject: 'Maths', tests: 1 }] },
      visits: 1,
      parentHasAppLogin: false,
    });
    // The current student comes before the old one with the same name.
    expect(await run('student_details', { student: 'ali raza' })).toMatchObject({
      status: 'ACTIVE',
    });
    expect(await run('student_details', { student: 'a' })).toMatchObject({
      error: expect.stringContaining('students match') as string,
      matches: expect.arrayContaining([
        expect.objectContaining({ name: 'Sara Khan', father: 'Imran Khan' }),
      ]) as object[],
    });
    expect(await run('student_details', { student: 'nobody' })).toHaveProperty('error');
    expect(await run('student_details', {})).toHaveProperty('error');
  });

  it('counts students and lists who came and who left', async () => {
    expect(await run('student_counts')).toMatchObject({
      active: 3,
      activeBoys: 2,
      activeGirls: 1,
      left: 1,
      admittedInPeriod: { count: 1, students: [expect.stringContaining('Sara Khan')] },
      leftInPeriod: { count: 1, students: [expect.stringContaining('Ali Raza')] },
    });
    expect(
      await run('student_counts', { class: '5-A', from: '2026-04-01', to: '2026-04-30' }),
    ).toMatchObject({ active: 2, admittedInPeriod: { count: 1 }, leftInPeriod: { count: 0 } });
    // Current students are listed before those who left.
    const found = await run('find_students', { query: 'ali raza' });
    expect(found).toMatchObject({ found: 2, currentStudents: 1 });
    expect((found.students as { status: string }[]).map((s) => s.status)).toEqual([
      'ACTIVE',
      'WITHDRAWN',
    ]);
  });

  it('sums up a month of attendance', async () => {
    const all = await run('attendance_month');
    expect(all).toMatchObject({
      month: '2026-11',
      percent: 50,
      absences: 2,
      mostAbsent: [{ name: 'Ali Raza', section: '5-A', absent: 2 }],
    });
    expect(all).toMatchObject({
      sectionsWithAttendance: '1 of 3',
      lowestPercentFirst: [{ section: '5-A', percent: 50, daysMarked: 2 }],
      noAttendanceMarkedAtAll: '5-B, 6-A',
    });
    expect(await run('attendance_month', { class: '5-A', month: '2026-11' })).toMatchObject({
      percent: 50,
      mostAbsent: [{ name: 'Ali Raza', absent: 2, percent: 0 }],
    });
    expect(await run('attendance_month', { month: '2027-01' })).toHaveProperty('error');
    expect(await run('attendance_month', { month: 'May' })).toHaveProperty('error');
  });

  it("shows a month's vouchers, who has not paid, and the receipts", async () => {
    expect(await run('fee_month')).toMatchObject({
      vouchers: 3,
      byStatus: { PAID: 1, PARTIALLY_PAID: 1, UNPAID: 1 },
      billed: 22500,
      paidOnTheseVouchers: 10500,
      pending: 12000,
      classes: [{ class: 'Class 5', billed: 22500, paid: 10500, pending: 12000 }],
      notPaid: {
        count: 2,
        students: [
          { name: 'Bilal Ahmed', section: '5-B', balance: 7500 },
          { name: 'Ali Raza', section: '5-A', balance: 4500 },
        ],
      },
    });
    expect(await run('fee_month', { class: '5-A' })).toMatchObject({ billed: 15000, vouchers: 2 });
    expect(await run('fee_month', { month: '2026-10' })).toMatchObject({ vouchers: 0 });

    expect(await run('payments')).toMatchObject({
      found: 2,
      collectedBy: [
        { name: 'Ayesha Noor', amount: 7500, receipts: 1 },
        { name: 'Test User', amount: 3000, receipts: 1 },
      ],
    });
    expect(await run('payments', { query: 'imran' })).toMatchObject({
      period: 'all dates',
      found: 1,
      receipts: [{ student: 'Sara Khan', amount: 7500, collectedBy: 'Ayesha Noor' }],
    });
    expect(await run('payments', { method: 'BANK' })).toMatchObject({ found: 0 });
    expect(await run('payments', { from: '2026-11-01', to: '2026-11-25' })).toMatchObject({
      found: 0,
    });
  });

  it('answers about income and expenses by word and by year', async () => {
    expect(await run('income_expense', { search: 'electric' })).toMatchObject({
      totalExpense: 4900,
      searchTotal: 4000,
      entries: [{ category: 'Electricity', amount: 4000, comment: 'November bill' }],
    });
    expect(await run('income_expense', { year: '2026' })).toMatchObject({
      months: [{ month: '2026-11', feeIncome: 10500, expense: 4900 }],
    });
    expect(await run('defaulters', { previousSessions: true })).toMatchObject({ students: 0 });
  });

  it('answers about class tests', async () => {
    expect(await run('class_tests', { class: '5-A' })).toMatchObject({
      submitted: 1,
      averagePercent: 62.5,
      tests: [
        {
          date: '2026-11-26',
          type: 'WEEKLY',
          subject: 'Maths',
          topic: 'Fractions',
          teacher: 'Ayesha Noor',
          averagePercent: 62.5,
        },
      ],
      best: [
        { name: 'Ali Raza', averagePercent: 75 },
        { name: 'Sara Khan', averagePercent: 50 },
      ],
    });
    expect(await run('class_tests')).toMatchObject({
      byTeacher: [{ teacher: 'Ayesha Noor', tests: 1, last: '2026-11-26' }],
    });
    expect(await run('class_tests', { subject: 'Urdu' })).toMatchObject({ submitted: 0 });
    // "Class 6" has no tests, even though the filter also knows sections.
    expect(await run('class_tests', { class: '6-A' })).toMatchObject({ submitted: 0, tests: [] });
  });

  it('answers about complaints, visitors, staff, classes, calendar and certificates', async () => {
    expect(await run('complaints')).toMatchObject({
      total: 2,
      byStatus: { OPEN: 1, RESOLVED: 1 },
      byCategory: { TRANSPORT: 1, FEES: 1 },
    });
    expect(await run('complaints', { status: 'OPEN', student: 'ali' })).toMatchObject({
      complaints: [{ subject: 'Van is late', status: 'OPEN', schoolReplied: true }],
    });
    expect(await run('visitors', { query: 'kamran' })).toMatchObject({
      total: 1,
      visitors: [{ name: 'Kamran', relation: 'Uncle', student: 'Ali Raza, 5-A' }],
    });
    expect(await run('staff_and_classes')).toMatchObject({
      teacherCount: 1,
      teachers: [{ name: 'Ayesha Noor', sections: ['5-A'] }],
      sectionsWithoutTeacher: ['5-B', '6-A'],
      classes: [
        { class: 'Class 5', students: 3, sections: ['A: 2', 'B: 1'], monthlyFee: 2500 },
        { class: 'Class 6', students: 0, sections: ['A: 0'], monthlyFee: 3000 },
      ],
    });
    expect(await run('staff_and_classes', { teacher: 'nobody' })).toMatchObject({
      teacherCount: 0,
    });
    expect(await run('calendar_and_certificates', { about: 'calendar' })).toMatchObject({
      session: { name: '2026-27', from: '2026-04-01', to: '2027-03-31' },
      today: 'WORKING',
      nextHoliday: { name: 'Winter break', from: '2026-12-25' },
      events: [{ name: 'Winter break', from: '2026-12-25', to: '2026-12-31' }],
    });
    expect(
      await run('calendar_and_certificates', { about: 'certificates', query: 'sara' }),
    ).toMatchObject({
      issuedByType: { CC: 1 },
      certificates: [{ no: 'CC-2026-0001', name: 'Sara Khan', date: '2026-11-15' }],
    });
    expect(await run('school_overview')).toMatchObject({
      openComplaints: 1,
      visitorsToday: 1,
      paymentsToReview: 0,
    });
  });

  it('never gives out phones, addresses or complaint texts, and takes odd input', async () => {
    const args = [
      {},
      { student: 'sara khan', query: 'ali', class: '5-A', about: 'certificates', exam: '' },
      { query: 'kamran', about: 'calendar', status: 'OPEN' },
    ];
    for (const { name } of TOOL_SPECS) {
      for (const a of args) {
        expect(JSON.stringify(await run(name, a)), name).not.toMatch(
          /SECRET|House 1|Street 2|0345|92345|1112233|1112244|9998877/,
        );
      }
      // The model may send nonsense: it must get an answer or an error text, never a crash.
      const odd = { from: 'x', to: 5, month: null, class: 'Class 99', limit: 'many', type: 'zzz' };
      expect(typeof (await run(name, odd)), name).toBe('object');
    }
    expect(await run('constructor')).toEqual({ error: 'Unknown tool constructor' });
  });
});
