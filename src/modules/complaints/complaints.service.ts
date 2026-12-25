import type { QueryFilter } from 'mongoose';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { newId } from '../../common/utils/ids.js';
import { pageResult, type PageResult } from '../../common/utils/pagination.js';
import { SchoolClass } from '../classes/classes.model.js';
import { complaintFromParent, complaintFromSchool } from '../notifications/events.js';
import { Student } from '../students/students.model.js';
import {
  Complaint,
  type ComplaintAttrs,
  type ComplaintReply,
  type ComplaintStatus,
} from './complaints.model.js';
import type {
  CreateComplaintInput,
  ListComplaintsQuery,
  StaffReplyInput,
} from './complaints.schemas.js';

export type ComplaintView = ComplaintAttrs;

const statusFilter = (status: ListComplaintsQuery['status']): QueryFilter<ComplaintAttrs> =>
  status === 'OPEN'
    ? { status: { $in: ['OPEN', 'IN_PROGRESS'] } }
    : status === 'RESOLVED'
      ? { status: 'RESOLVED' }
      : {};

/** What a staff member may see: the Admin everything, a teacher only their sections. */
const staffScope = (user: AuthUser): QueryFilter<ComplaintAttrs> =>
  user.role === 'ADMIN' ? {} : { sectionId: { $in: user.assignedSectionIds } };

async function list(
  filter: QueryFilter<ComplaintAttrs>,
  query: ListComplaintsQuery,
): Promise<PageResult<ComplaintView> & { openCount: number }> {
  const where = { ...filter, ...statusFilter(query.status) };
  const [items, total, openCount] = await Promise.all([
    Complaint.find(where)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    Complaint.countDocuments(where),
    Complaint.countDocuments({ ...filter, status: { $in: ['OPEN', 'IN_PROGRESS'] } }),
  ]);
  return { ...pageResult(items, total, { ...query, sort: '-createdAt' }), openCount };
}

const reply = (user: AuthUser, message: string): ComplaintReply => ({
  _id: newId(),
  byUserId: user.id,
  byName: user.fullName,
  byRole: user.role,
  message,
  at: new Date(),
});

const setStatus = (
  doc: { status: ComplaintStatus; resolvedAt: Date | null },
  status: ComplaintStatus,
) => {
  doc.status = status;
  doc.resolvedAt = status === 'RESOLVED' ? new Date() : null;
};

/* ---------- Parent ---------- */

export async function createComplaint(
  user: AuthUser,
  input: CreateComplaintInput,
): Promise<ComplaintView> {
  if (!user.studentIds.includes(input.studentId)) {
    throw new AppError('NOT_FOUND', 'Student not found.');
  }
  const student = await Student.findById(input.studentId, { fullName: 1, current: 1 }).lean();
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  const schoolClass = await SchoolClass.findById(student.current.classId, {
    name: 1,
    sections: 1,
  }).lean();
  const section = schoolClass?.sections.find((s) => s._id === student.current.sectionId)?.name;
  const complaint = await Complaint.create({
    studentId: student._id,
    classId: student.current.classId,
    sectionId: student.current.sectionId,
    studentName: student.fullName,
    className: [schoolClass?.name, section].filter(Boolean).join('-'),
    parentUserId: user.id,
    parentName: user.fullName,
    category: input.category,
    subject: input.subject,
    message: input.message,
  });
  complaintFromParent(complaint, true);
  return complaint.toObject();
}

export const listParentComplaints = (user: AuthUser, query: ListComplaintsQuery) =>
  list({ parentUserId: user.id }, query);

async function parentComplaint(user: AuthUser, id: string) {
  const complaint = await Complaint.findOne({ _id: id, parentUserId: user.id });
  if (!complaint) throw new AppError('NOT_FOUND', 'Complaint not found.');
  return complaint;
}

export async function getParentComplaint(user: AuthUser, id: string): Promise<ComplaintView> {
  return (await parentComplaint(user, id)).toObject();
}

/** A parent adds to their complaint; a resolved one opens again. */
export async function parentReply(
  user: AuthUser,
  id: string,
  message: string,
): Promise<ComplaintView> {
  const complaint = await parentComplaint(user, id);
  complaint.replies.push(reply(user, message));
  if (complaint.status === 'RESOLVED') setStatus(complaint, 'OPEN');
  await complaint.save();
  complaintFromParent(complaint, false);
  return complaint.toObject();
}

/* ---------- Admin and teachers ---------- */

export const listStaffComplaints = (user: AuthUser, query: ListComplaintsQuery) =>
  list(staffScope(user), query);

async function staffComplaint(user: AuthUser, id: string) {
  const complaint = await Complaint.findOne({ _id: id, ...staffScope(user) });
  if (!complaint) throw new AppError('NOT_FOUND', 'Complaint not found.');
  return complaint;
}

export async function getStaffComplaint(user: AuthUser, id: string): Promise<ComplaintView> {
  return (await staffComplaint(user, id)).toObject();
}

export async function staffReply(
  user: AuthUser,
  id: string,
  input: StaffReplyInput,
): Promise<ComplaintView> {
  const complaint = await staffComplaint(user, id);
  complaint.replies.push(reply(user, input.message));
  if (input.status) setStatus(complaint, input.status);
  else if (complaint.status === 'OPEN') setStatus(complaint, 'IN_PROGRESS');
  await complaint.save();
  complaintFromSchool(complaint, 'REPLY');
  return complaint.toObject();
}

export async function changeStatus(
  user: AuthUser,
  id: string,
  status: ComplaintStatus,
): Promise<ComplaintView> {
  const complaint = await staffComplaint(user, id);
  const resolvedNow = status === 'RESOLVED' && complaint.status !== 'RESOLVED';
  setStatus(complaint, status);
  await complaint.save();
  if (resolvedNow) complaintFromSchool(complaint, 'RESOLVED');
  return complaint.toObject();
}
