import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import { newId } from '../../common/utils/ids.js';

/*
 * Complaints from parents about their child. A parent writes one from the app; the Admin and
 * the teachers of the child's section see it, reply and mark it in progress / resolved. The
 * parent sees the replies. Online only (not synced to phones).
 */

export const COMPLAINT_CATEGORIES = [
  'FEES',
  'STUDIES',
  'BEHAVIOUR',
  'TEACHER',
  'TRANSPORT',
  'FACILITIES',
  'OTHER',
] as const;
export const COMPLAINT_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED'] as const;

export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];
export type ComplaintStatus = (typeof COMPLAINT_STATUSES)[number];

export interface ComplaintReply {
  _id: string;
  byUserId: string;
  byName: string;
  byRole: 'ADMIN' | 'TEACHER' | 'PARENT';
  message: string;
  at: Date;
}

export interface ComplaintAttrs {
  _id: string;
  studentId: string;
  /** The child's class and section when the complaint was made (teachers see their sections). */
  classId: string;
  sectionId: string;
  studentName: string;
  className: string;
  /** The parent login that wrote it. */
  parentUserId: string;
  parentName: string;
  category: ComplaintCategory;
  subject: string;
  message: string;
  status: ComplaintStatus;
  replies: ComplaintReply[];
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const replySchema = new Schema<ComplaintReply>(
  {
    _id: { type: String, default: newId },
    byUserId: { type: String, required: true },
    byName: { type: String, required: true },
    byRole: { type: String, enum: ['ADMIN', 'TEACHER', 'PARENT'], required: true },
    message: { type: String, required: true, trim: true, maxlength: 1000 },
    at: { type: Date, required: true, default: () => new Date() },
  },
  { _id: false, versionKey: false },
);

const complaintSchema = new Schema<ComplaintAttrs>(
  {
    _id: { type: String, default: newId },
    studentId: { type: String, required: true },
    classId: { type: String, required: true },
    sectionId: { type: String, required: true },
    studentName: { type: String, required: true },
    className: { type: String, required: true },
    parentUserId: { type: String, required: true },
    parentName: { type: String, required: true },
    category: { type: String, enum: COMPLAINT_CATEGORIES, required: true },
    subject: { type: String, required: true, trim: true, maxlength: 100 },
    message: { type: String, required: true, trim: true, maxlength: 1000 },
    status: { type: String, enum: COMPLAINT_STATUSES, required: true, default: 'OPEN' },
    replies: { type: [replySchema], default: [] },
    resolvedAt: { type: Date, default: null },
  },
  { collection: 'complaints', timestamps: true, versionKey: false },
);
complaintSchema.index({ status: 1, createdAt: -1 });
complaintSchema.index({ sectionId: 1, createdAt: -1 });
complaintSchema.index({ parentUserId: 1, createdAt: -1 });

export const Complaint = mongoose.model<ComplaintAttrs>('Complaint', complaintSchema);
export type ComplaintDoc = HydratedDocument<ComplaintAttrs>;
