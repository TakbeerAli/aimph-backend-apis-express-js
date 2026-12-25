import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import {
  ADMIN_FEATURES,
  PERMISSIONS,
  type AdminFeature,
  type PermissionGrant,
} from '../../common/permissions.js';
import { newId } from '../../common/utils/ids.js';
import { syncPlugin, type SyncFields } from '../../db/syncPlugin.js';

/** STAFF was renamed to TEACHER (scripts/migrate-teachers.ts converts old users). */
/** PARENT: one login per family (username = the guardian's phone digits), read-only. */
export const ROLES = ['ADMIN', 'TEACHER', 'PARENT'] as const;
export type Role = (typeof ROLES)[number];

/** Device codes appear in receipt numbers (`R-T01-00087`), so no dashes. */
export const DEVICE_CODE_REGEX = /^[A-Z][A-Z0-9]{0,4}$/;

export interface UserAttrs extends SyncFields {
  _id: string;
  fullName: string;
  username: string;
  passwordHash: string;
  role: Role;
  deviceCode: string;
  lastReceiptSeq: number;
  /** Teacher: the class-sections they collect fees and mark attendance for. */
  assignedSectionIds: string[];
  /** Parent: the children this login may see. */
  studentIds: string[];
  /**
   * Teacher: extra permissions from the Admin, e.g. attendance or fee collection for more
   * classes (or all), the visitor register, admissions, certificates, income & expense.
   */
  permissions: PermissionGrant[];
  /**
   * Admin: the Super Admin has every feature and creates the other Admins. Set only in the
   * database (scripts/make-super-admin.ts), never through the API.
   */
  isSuperAdmin: boolean;
  /** Admin: the features given by the Super Admin; null = all of them. */
  adminFeatures: AdminFeature[] | null;
  /**
   * Parent: the password the school gave, encrypted (common/secretBox), so the Admin can look
   * it up again. null when the parent chose their own.
   */
  portalPassword: string | null;
  /**
   * Sync bookkeeping (never sent to phones). sectionsAddedSeq: when a section was last given
   * to this teacher (or an Admin's features changed); their phone must pull again from 0.
   * revokedSections: sections taken away, so the phone deletes their local data.
   */
  sectionsAddedSeq: number;
  revokedSections: { sectionId: string; seq: number }[];
  isActive: boolean;
  /** Deleted by the Super Admin; only the name stays, for old receipts and attendance. */
  isDeleted?: boolean;
  /** Optional mobile number, for the Admin's reference. */
  phone: string | null;
  /** Set when the Admin creates the user or resets the password; cleared by change-password. */
  mustChangePassword: boolean;
  refreshTokenHash: string | null;
  /**
   * Parent: one refresh-token hash per signed-in phone (mother and father may share a login),
   * newest last, at most MAX_PARENT_SESSIONS. Staff use refreshTokenHash (one phone each).
   */
  sessionHashes: string[];
  lastLoginAt: Date | null;
  lastSyncAt: Date | null;
}

const userSchema = new Schema<UserAttrs>(
  {
    _id: { type: String, default: newId },
    fullName: { type: String, required: true, trim: true, maxlength: 80 },
    username: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 30,
      unique: true,
    },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ROLES, required: true },
    deviceCode: { type: String, required: true, unique: true, match: DEVICE_CODE_REGEX },
    lastReceiptSeq: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: 'lastReceiptSeq must be an integer' },
    },
    assignedSectionIds: { type: [String], default: [] },
    studentIds: { type: [String], default: [] },
    permissions: {
      type: [
        {
          _id: false,
          key: { type: String, enum: PERMISSIONS, required: true },
          allClasses: { type: Boolean, default: false },
          classIds: { type: [String], default: [] },
        },
      ],
      default: [],
    },
    isSuperAdmin: { type: Boolean, default: false },
    adminFeatures: { type: [{ type: String, enum: ADMIN_FEATURES }], default: null },
    portalPassword: { type: String, default: null, select: false },
    sectionsAddedSeq: { type: Number, default: 0 },
    revokedSections: {
      type: [{ _id: false, sectionId: { type: String, required: true }, seq: Number }],
      default: [],
    },
    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean },
    phone: { type: String, default: null, trim: true, maxlength: 25 },
    mustChangePassword: { type: Boolean, default: false },
    refreshTokenHash: { type: String, default: null, select: false },
    sessionHashes: { type: [String], default: [], select: false },
    lastLoginAt: { type: Date, default: null },
    lastSyncAt: { type: Date, default: null },
  },
  {
    collection: 'users',
    timestamps: true,
    versionKey: false,
    toJSON: {
      // Hashes and sync bookkeeping never leave the server, even when selected explicitly.
      transform: (_doc, ret) => {
        const {
          passwordHash,
          refreshTokenHash,
          sessionHashes,
          portalPassword,
          sectionsAddedSeq,
          revokedSections,
          ...rest
        } = ret;
        return rest;
      },
    },
  },
);
userSchema.index({ studentIds: 1 });
userSchema.plugin(syncPlugin);

export const MAX_PARENT_SESSIONS = 5;

export const User = mongoose.model<UserAttrs>('User', userSchema);
export type UserDoc = HydratedDocument<UserAttrs>;
