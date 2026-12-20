import type { RequestHandler } from 'express';
import { AppError } from './errors.js';
import type { AuthUser } from './middleware/auth.js';

/*
 * Permissions the Admin can give a teacher, on top of their own class:
 *   ATTENDANCE, FEES       mark attendance / collect fees, for all classes or chosen classes
 *   VISITORS, ADMISSION,   the visitor register, admitting (and editing) students,
 *   CERTIFICATES, EXPENSES certificates, and the income & expense book
 * The Admin can always do everything; parents have none of these.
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

/** Admin: always. Teacher: only when the Admin gave this permission. */
export const hasPermission = (user: AuthUser, key: Permission) =>
  user.role === 'ADMIN' || (user.role === 'TEACHER' && user.permissions.includes(key));

/** Route guard: the Admin, or a teacher with this permission. */
export function requirePermission(key: Permission): RequestHandler {
  return (req, _res, next) => {
    if (!req.user || !hasPermission(req.user, key)) {
      throw new AppError('FORBIDDEN', 'You do not have permission to do this.');
    }
    next();
  };
}
