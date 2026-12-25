import mongoose, { Schema, type ClientSession } from 'mongoose';
import { newId } from './utils/ids.js';

export type AuditAction =
  | 'LOGIN'
  | 'LOGIN_FAILED'
  | 'PASSWORD_CHANGE'
  | 'PASSWORD_RESET'
  | 'USER_CREATE'
  | 'USER_UPDATE'
  | 'USER_SIGN_OUT'
  | 'ADMIN_CREATE'
  | 'ADMIN_UPDATE'
  | 'SUPER_ADMIN_SET'
  | 'TEACHER_CREATE'
  | 'TEACHER_UPDATE'
  | 'SECTIONS_ASSIGN'
  | 'PERMISSIONS_ASSIGN'
  | 'SETTINGS_UPDATE'
  | 'SESSION_CREATE'
  | 'SESSION_SET_CURRENT'
  | 'CLASS_CREATE'
  | 'CLASS_UPDATE'
  | 'SECTION_CREATE'
  | 'SECTION_UPDATE'
  | 'SECTION_DELETE'
  | 'CLASS_DELETE'
  | 'SESSION_DELETE'
  | 'USER_DELETE'
  | 'STUDENT_DELETE'
  | 'SUBJECT_DELETE'
  | 'COMPLAINT_DELETE'
  | 'STUDENT_CREATE'
  | 'STUDENTS_IMPORT'
  | 'STUDENT_UPDATE'
  | 'STUDENT_WITHDRAW'
  | 'STUDENT_REJOIN'
  | 'SECTION_CHANGE'
  | 'CLASS_PROMOTE'
  | 'PAYMENT_CREATE'
  | 'PAYMENT_REVERSE'
  | 'PAYMENT_RESOLVE'
  | 'FINE_ADD'
  | 'DUES_WAIVE'
  | 'VOUCHER_CANCEL'
  | 'VOUCHERS_GENERATE'
  | 'OPENING_BALANCES_CREATE'
  | 'FEE_STRUCTURE_UPDATE'
  | 'CERT_ISSUE'
  | 'CERT_CANCEL'
  | 'CERT_REPRINT'
  | 'CERT_SETTINGS_UPDATE'
  | 'CERT_SIGNATURE_CHANGE'
  | 'CERT_STAMP_CHANGE'
  | 'CALENDAR_EVENT_CREATE'
  | 'CALENDAR_EVENT_UPDATE'
  | 'CALENDAR_EVENT_DELETE'
  | 'WEEKLY_OFF_UPDATE'
  | 'ATTENDANCE_CREATE'
  | 'ATTENDANCE_UPDATE'
  | 'ATTENDANCE_ADMIN_CORRECTION'
  | 'ATTENDANCE_CONFLICT'
  | 'PARENT_ACCOUNT_CREATE'
  | 'PARENT_ACCOUNT_LINK'
  | 'PORTAL_PASSWORD_VIEW'
  | 'STUDENT_PHOTO_CHANGE'
  | 'LEDGER_ENTRY_CREATE'
  | 'LEDGER_ENTRY_UPDATE'
  | 'LEDGER_ENTRY_DELETE'
  | 'VISITOR_CREATE'
  | 'VISITOR_UPDATE'
  | 'VISITOR_DELETE'
  | 'EXAM_CREATE'
  | 'EXAM_UPDATE'
  | 'EXAM_DELETE'
  | 'EXAM_OPEN'
  | 'EXAM_LOCK'
  | 'EXAM_REOPEN'
  | 'EXAM_PUBLISH'
  | 'MARK_CORRECTION'
  | 'SUBJECT_CHANGE'
  | 'CLASS_SUBJECTS_CHANGE'
  | 'RESULT_SETTINGS_UPDATE'
  | 'TEST_REOPEN'
  | 'TEST_MARK_CORRECT'
  | 'TEST_DELETE';

export interface AuditEntry {
  action: AuditAction;
  userId: string | null;
  entity: string;
  entityId?: string | null;
  deviceCode?: string;
  clientAt?: Date;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
}

const auditSchema = new Schema(
  {
    _id: { type: String, default: newId },
    at: { type: Date, default: () => new Date(), required: true },
    clientAt: { type: Date },
    userId: { type: String, default: null },
    deviceCode: { type: String },
    action: { type: String, required: true },
    entity: { type: String, required: true },
    entityId: { type: String, default: null },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    reason: { type: String },
  },
  { collection: 'audit_logs', versionKey: false, minimize: true },
);

auditSchema.index({ entity: 1, entityId: 1, at: -1 });
auditSchema.index({ userId: 1, at: -1 });
auditSchema.index({ action: 1, at: -1 });

// Insert-only: block every update and delete path.
const blocked = () => {
  throw new Error('audit_logs is insert-only.');
};
auditSchema.pre(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
  ],
  blocked,
);
auditSchema.pre('save', function () {
  if (!this.isNew) blocked();
});

export const AuditLog = mongoose.model('AuditLog', auditSchema);

/** Writes one audit entry, in the caller's transaction when a session is given. */
export async function writeAudit(session: ClientSession | null, entry: AuditEntry): Promise<void> {
  await AuditLog.create([entry], { session });
}

/** Returns `{ before, after }` holding only the keys whose values differ. */
export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      changedBefore[key] = before[key];
      changedAfter[key] = after[key];
    }
  }
  return { before: changedBefore, after: changedAfter };
}
