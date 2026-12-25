import mongoose, { Schema } from 'mongoose';
import { logger } from '../../common/logger.js';
import { staticScopes, type AuthUser } from '../../common/middleware/auth.js';
import { today, todayString } from '../../common/utils/dates.js';
import { env } from '../../config/env.js';
import { sectionsStatus } from '../attendance/attendance.reports.js';
import { Student } from '../students/students.model.js';
import { OPEN_BALANCE, Voucher } from '../vouchers/vouchers.model.js';
import { pushTransport } from './fcm.js';
import { messages } from './messages.js';
import { send, sendToParents, type Notice } from './notify.js';

/* Daily reminders: fees due in 3 days or due yesterday (parents), attendance (teachers). */

const DAY_MS = 86_400_000;
const DUE_SOON_DAYS = 3;

/** One row per job and day, so two servers (or a restart) never send a reminder twice. */
const JobRun = mongoose.model<{ _id: string; at: Date }>(
  'JobRun',
  new Schema(
    { _id: { type: String, required: true }, at: { type: Date, required: true } },
    { collection: 'job_runs', versionKey: false },
  ),
);

async function firstRunToday(job: string): Promise<boolean> {
  try {
    await JobRun.create({ _id: `${job}:${todayString()}`, at: new Date() });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

export async function feeReminders(): Promise<void> {
  const base = today().getTime();
  const dueSoon = new Date(base + DUE_SOON_DAYS * DAY_MS);
  const dueYesterday = new Date(base - DAY_MS);
  const rows = await Voucher.aggregate<{
    _id: { studentId: string; dueDate: Date };
    amount: number;
  }>([
    { $match: { ...OPEN_BALANCE, dueDate: { $in: [dueSoon, dueYesterday] } } },
    {
      $group: {
        _id: { studentId: '$studentId', dueDate: '$dueDate' },
        amount: { $sum: '$balance' },
      },
    },
  ]);
  const students = await Student.find(
    { _id: { $in: rows.map((r) => r._id.studentId) }, status: 'ACTIVE' },
    { fullName: 1 },
  ).lean();
  const names = new Map(students.map((s) => [s._id, s.fullName]));
  await sendToParents(
    rows.flatMap(({ _id: { studentId, dueDate }, amount }) => {
      const name = names.get(studentId);
      if (name === undefined) return []; // left the school
      const notice: Notice = {
        text:
          dueDate.getTime() === dueSoon.getTime()
            ? messages.feeDueSoon(name, amount, dueDate)
            : messages.feeOverdue(name, amount),
        channel: 'fees',
        data: { type: 'fees', studentId, studentName: name },
      };
      return [{ studentId, notice }];
    }),
  );
}

export async function attendanceReminders(): Promise<void> {
  const system: AuthUser = {
    id: 'system',
    username: 'system',
    fullName: 'System',
    role: 'ADMIN',
    deviceCode: 'A',
    assignedSectionIds: [],
    studentIds: [],
    ...staticScopes({ role: 'ADMIN', assignedSectionIds: [] }),
  };
  const status = await sectionsStatus(system, todayString());
  if (!status.isWorkingDay) return;
  const byTeacher = new Map<string, { label: string; sectionId: string }[]>();
  for (const s of status.sections) {
    if (s.marked || !s.teacher) continue;
    byTeacher.set(s.teacher._id, [
      ...(byTeacher.get(s.teacher._id) ?? []),
      { label: s.label, sectionId: s.sectionId },
    ]);
  }
  await send(
    [...byTeacher].map(([userId, sections]) => ({
      userId,
      notice: {
        text: messages.attendanceNotMarked(sections.map((s) => s.label).join(', ')),
        channel: 'attendance' as const,
        data: {
          type: 'markAttendance',
          ...(sections.length === 1 && sections[0] && { sectionId: sections[0].sectionId }),
        },
      },
    })),
  );
}

const JOBS = [
  { name: 'attendance-reminder', hour: 10, run: attendanceReminders },
  { name: 'fee-reminder', hour: 11, run: feeReminders },
];
/** After a restart a missed reminder is still sent, but not late in the day. */
const LATEST_HOURS = 4;

const hourFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.TZ_BUSINESS,
  hour: '2-digit',
  hourCycle: 'h23',
});

export async function runDueReminders(now = new Date()): Promise<void> {
  if (!pushTransport()) return;
  const hour = Number(hourFormatter.format(now));
  for (const job of JOBS) {
    if (hour < job.hour || hour >= job.hour + LATEST_HOURS) continue;
    try {
      if (await firstRunToday(job.name)) await job.run();
    } catch (err) {
      logger.error({ err, job: job.name }, 'Reminder job failed');
    }
  }
}

/** Checks every 5 minutes (school time). Returns a function that stops it. */
export function startReminders(): () => void {
  const timer = setInterval(() => void runDueReminders(), 5 * 60_000);
  timer.unref();
  void runDueReminders();
  return () => clearInterval(timer);
}
