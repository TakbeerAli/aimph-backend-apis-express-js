import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { addMonths, businessDayStart } from '../../common/utils/dates.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Student } from '../students/students.model.js';
import { Visitor, type VisitorAttrs } from './visitors.model.js';
import type {
  CreateVisitorInput,
  ListVisitorsQuery,
  UpdateVisitorInput,
} from './visitors.schemas.js';

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The student's name and class ("Class 5-A") from the records. */
async function studentInfo(studentId: string) {
  const student = await Student.findById(studentId, { fullName: 1, current: 1 }).lean();
  if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
  const schoolClass = await SchoolClass.findById(student.current.classId, {
    name: 1,
    sections: 1,
  }).lean();
  const section = schoolClass?.sections.find((s) => s._id === student.current.sectionId)?.name;
  return {
    studentName: student.fullName,
    className: [schoolClass?.name, section].filter(Boolean).join('-'),
  };
}

export async function createVisitor(
  user: AuthUser,
  input: CreateVisitorInput,
): Promise<VisitorAttrs> {
  const student = input.studentId
    ? await studentInfo(input.studentId)
    : { studentName: input.studentName, className: '' };
  const visitor = await Visitor.create({
    ...input,
    ...student,
    visitedAt: input.visitedAt ? new Date(input.visitedAt) : new Date(),
    createdBy: user.id,
    createdByName: user.fullName,
  });
  await writeAudit(null, {
    action: 'VISITOR_CREATE',
    userId: user.id,
    entity: 'visitors',
    entityId: visitor._id,
    after: { visitorName: visitor.visitorName, studentId: visitor.studentId },
  });
  return visitor.toObject();
}

async function visitorOrThrow(id: string) {
  const visitor = await Visitor.findOne({ _id: id, isDeleted: false });
  if (!visitor) throw new AppError('NOT_FOUND', 'Visitor entry not found.');
  return visitor;
}

export async function updateVisitor(
  user: AuthUser,
  id: string,
  input: UpdateVisitorInput,
): Promise<VisitorAttrs> {
  const visitor = await visitorOrThrow(id);
  if (input.visitorName !== undefined) visitor.visitorName = input.visitorName;
  if (input.phone !== undefined) visitor.phone = input.phone;
  if (input.relation !== undefined) visitor.relation = input.relation;
  if (input.reason !== undefined) visitor.reason = input.reason;
  if (input.visitedAt !== undefined) visitor.visitedAt = new Date(input.visitedAt);
  if (input.studentId !== undefined) {
    visitor.studentId = input.studentId;
    const info = input.studentId
      ? await studentInfo(input.studentId)
      : { studentName: input.studentName ?? '', className: '' };
    visitor.studentName = info.studentName;
    visitor.className = info.className;
  } else if (input.studentName !== undefined && !visitor.studentId) {
    visitor.studentName = input.studentName;
  }
  await visitor.save();
  await writeAudit(null, {
    action: 'VISITOR_UPDATE',
    userId: user.id,
    entity: 'visitors',
    entityId: visitor._id,
  });
  return visitor.toObject();
}

export async function deleteVisitor(user: AuthUser, id: string): Promise<{ deleted: true }> {
  const visitor = await visitorOrThrow(id);
  visitor.isDeleted = true;
  await visitor.save();
  await writeAudit(null, {
    action: 'VISITOR_DELETE',
    userId: user.id,
    entity: 'visitors',
    entityId: visitor._id,
    before: { visitorName: visitor.visitorName },
  });
  return { deleted: true };
}

/** The visits of one month (school time), newest first. */
export async function listVisitors(
  query: ListVisitorsQuery,
): Promise<{ month: string; items: VisitorAttrs[] }> {
  const filter: Record<string, unknown> = {
    isDeleted: false,
    visitedAt: {
      $gte: businessDayStart(`${query.month}-01`),
      $lt: businessDayStart(`${addMonths(query.month, 1)}-01`),
    },
  };
  if (query.q) {
    const re = new RegExp(escapeRegex(query.q), 'i');
    filter.$or = [{ visitorName: re }, { studentName: re }, { phone: re }, { reason: re }];
  }
  const items = await Visitor.find(filter).sort({ visitedAt: -1, _id: -1 }).lean();
  return { month: query.month, items };
}
