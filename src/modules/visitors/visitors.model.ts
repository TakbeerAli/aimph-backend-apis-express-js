import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import { newId } from '../../common/utils/ids.js';

/*
 * Visitor register (Admin only): who came to the school, for which student (optional),
 * why, and when. Online only. Deleted entries are kept with isDeleted.
 */

export interface VisitorAttrs {
  _id: string;
  visitorName: string;
  /** Optional, as typed (not every visitor gives a number). */
  phone: string;
  /** e.g. "Father", "Uncle", "Inspector". Optional. */
  relation: string;
  /** The student visited, if any (name and class kept as they were on the day). */
  studentId: string | null;
  studentName: string;
  className: string;
  reason: string;
  /** Date and time of the visit. */
  visitedAt: Date;
  createdBy: string;
  createdByName: string;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const visitorSchema = new Schema<VisitorAttrs>(
  {
    _id: { type: String, default: newId },
    visitorName: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, trim: true, maxlength: 30, default: '' },
    relation: { type: String, trim: true, maxlength: 40, default: '' },
    studentId: { type: String, default: null },
    studentName: { type: String, trim: true, maxlength: 80, default: '' },
    className: { type: String, default: '' },
    reason: { type: String, required: true, trim: true, maxlength: 300 },
    visitedAt: { type: Date, required: true },
    createdBy: { type: String, required: true },
    createdByName: { type: String, required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { collection: 'visitors', timestamps: true, versionKey: false },
);
visitorSchema.index({ isDeleted: 1, visitedAt: -1 });
visitorSchema.index({ studentId: 1, visitedAt: -1 });

export const Visitor = mongoose.model<VisitorAttrs>('Visitor', visitorSchema);
export type VisitorDoc = HydratedDocument<VisitorAttrs>;
