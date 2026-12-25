import type { RequestHandler } from 'express';
import { AppError } from './errors.js';
import type { AuthUser } from './middleware/auth.js';

/*
 * Permissions the Admin can give a teacher, on top of their own class:
 *   ATTENDANCE, FEES       mark attendance / collect fees, for all classes or chosen classes
 *   VISITORS, ADMISSION,   the visitor register, admitting (and editing) students,
 *   CERTIFICATES, EXPENSES certificates, and the income & expense book
 * An Admin has the features the Super Admin gave (ADMIN_FEATURES, all by default); parents
 * have none of these.
 */

export const PERMISSIONS = [
  'ATTENDANCE',
  'FEES',
  'VISITORS',
  'ADMISSION',
  'CERTIFICATES',
  'EXPENSES',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * What the Super Admin can give an Admin. An Admin with every feature (the default) has
 * `adminFeatures: null`, so features added later are included too.
 */
export const ADMIN_FEATURES = [
  'STUDENTS', // admit, edit, withdraw, promote, school records
  'PARENT_LOGINS', // student portal logins and their passwords
  'ATTENDANCE',
  'FEES', // vouchers, payments, fee structure, fee reports
  'EXPENSES',
  'CERTIFICATES',
  'RESULTS',
  'TESTS',
  'COMPLAINTS',
  'VISITORS',
  'TEACHERS',
  'SETTINGS', // school profile, sessions, classes, calendar
  'ASSISTANT',
] as const;
export type AdminFeature = (typeof ADMIN_FEATURES)[number];

/** Features that need the students' list (an Admin with none of them never gets it). */
const NEED_STUDENTS: readonly AdminFeature[] = [
  'STUDENTS',
  'PARENT_LOGINS',
  'ATTENDANCE',
  'FEES',
  'CERTIFICATES',
  'RESULTS',
  'TESTS',
  'COMPLAINTS',
  'VISITORS',
];

export const seesStudents = (features: readonly AdminFeature[]) =>
  features.some((f) => NEED_STUDENTS.includes(f));

/** The features of an Admin account; none for other roles. */
export const featuresOf = (user: {
  role: string;
  isSuperAdmin?: boolean;
  adminFeatures?: readonly AdminFeature[] | null;
}): AdminFeature[] =>
  user.role !== 'ADMIN'
    ? []
    : user.isSuperAdmin || !user.adminFeatures
      ? [...ADMIN_FEATURES]
      : [...user.adminFeatures];

/** A MongoDB filter for the Admins who have this feature (who to notify). */
export const adminsWith = (feature: AdminFeature) => ({
  role: 'ADMIN' as const,
  $or: [{ isSuperAdmin: true }, { adminFeatures: null }, { adminFeatures: feature }],
});

/** The two permissions that apply to classes (all of them, or the ones chosen). */
export const CLASS_PERMISSIONS: readonly Permission[] = ['ATTENDANCE', 'FEES'];

/** One permission given to a teacher. allClasses / classIds only matter for class permissions. */
export interface PermissionGrant {
  key: Permission;
  allClasses: boolean;
  classIds: string[];
}

/** Sections a user may work with for one class permission: every section, or these. */
export interface SectionScope {
  all: boolean;
  sectionIds: string[];
}

export const FULL_SCOPE: SectionScope = { all: true, sectionIds: [] };

/** Class id → its section ids, enough to turn chosen classes into sections. */
export type ClassSections = Map<string, string[]>;

/**
 * A teacher's sections for one class permission: always their own sections, plus every
 * section (all classes) or the sections of the chosen classes.
 */
export function scopeFor(
  key: Permission,
  assignedSectionIds: string[],
  grants: PermissionGrant[],
  classSections: ClassSections,
): SectionScope {
  const grant = grants.find((g) => g.key === key);
  if (grant?.allClasses) return FULL_SCOPE;
  const fromClasses = (grant?.classIds ?? []).flatMap((id) => classSections.get(id) ?? []);
  return { all: false, sectionIds: [...new Set([...assignedSectionIds, ...fromClasses])] };
}

/** Both class scopes together: what a teacher may look up and keep on their phone. */
export function unionScope(...scopes: SectionScope[]): SectionScope {
  if (scopes.some((s) => s.all)) return FULL_SCOPE;
  return { all: false, sectionIds: [...new Set(scopes.flatMap((s) => s.sectionIds))] };
}

export const inScope = (scope: SectionScope, sectionId: string) =>
  scope.all || scope.sectionIds.includes(sectionId);

/** A Mongo condition for a section field: undefined (no limit) or `{ $in: [...] }`. */
export const scopeCondition = (scope: SectionScope) =>
  scope.all ? undefined : { $in: scope.sectionIds };

/** An Admin (never a teacher) with this feature. */
export const hasFeature = (user: AuthUser, feature: AdminFeature) =>
  user.role === 'ADMIN' && user.features.includes(feature);

/** Admin: with the matching feature. Teacher: only when the Admin gave this permission. */
export const hasPermission = (user: AuthUser, key: Permission) =>
  hasFeature(user, key === 'ADMISSION' ? 'STUDENTS' : key) ||
  (user.role === 'TEACHER' && user.permissions.includes(key));

const forbidden = () => new AppError('FORBIDDEN', 'You do not have permission to do this.');

/** Route guard: only an Admin who has one of these features. */
export function requireFeature(...features: AdminFeature[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user || !features.some((f) => hasFeature(user, f))) throw forbidden();
    next();
  };
}

/** Route guard for modules teachers use too: an Admin needs one of these features. */
export function adminNeeds(...features: AdminFeature[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) throw forbidden();
    if (user.role === 'ADMIN' && !features.some((f) => hasFeature(user, f))) throw forbidden();
    next();
  };
}

/** Route guard: the Super Admin only. */
export const requireSuperAdmin: RequestHandler = (req, _res, next) => {
  if (!req.user?.isSuperAdmin) throw forbidden();
  next();
};

/** Route guard: an Admin with the matching feature, or a teacher with this permission. */
export function requirePermission(key: Permission): RequestHandler {
  return (req, _res, next) => {
    if (!req.user || !hasPermission(req.user, key)) throw forbidden();
    next();
  };
}
