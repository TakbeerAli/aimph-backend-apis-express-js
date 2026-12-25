import type { Request, RequestHandler } from 'express';
import { AppError } from '../errors.js';
import {
  featuresOf,
  FULL_SCOPE,
  scopeFor,
  seesStudents,
  unionScope,
  type AdminFeature,
  type ClassSections,
  type Permission,
  type PermissionGrant,
  type SectionScope,
} from '../permissions.js';
import { verifyAccessToken } from '../../modules/auth/tokens.js';
import { SchoolClass } from '../../modules/classes/classes.model.js';
import { User, type Role } from '../../modules/users/users.model.js';

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  role: Role;
  deviceCode: string;
  /** Teacher: their own class-sections (class teacher). */
  assignedSectionIds: string[];
  /** Parent: the children this login may see. */
  studentIds: string[];
  /** The Super Admin: every feature, and creates the other Admins. */
  isSuperAdmin: boolean;
  /** Admin: the features they may use (all of them for most Admins). */
  features: AdminFeature[];
  /** Teacher: the permissions the Admin gave them. */
  permissions: Permission[];
  /** Sections this user may mark attendance for (own sections + given classes). */
  attendanceScope: SectionScope;
  /** Sections this user may collect fees for (own sections + given classes). */
  feeScope: SectionScope;
  /**
   * Students they may look up and keep on their phone: attendanceScope and feeScope together,
   * or every student with the visitor, admission or certificate permission.
   */
  studentScope: SectionScope;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

const NO_SCOPE: SectionScope = { all: false, sectionIds: [] };

type Scopes = Pick<
  AuthUser,
  'isSuperAdmin' | 'features' | 'permissions' | 'attendanceScope' | 'feeScope' | 'studentScope'
>;

interface ScopeSource {
  role: Role;
  assignedSectionIds: string[];
  permissions?: PermissionGrant[];
  isSuperAdmin?: boolean;
  adminFeatures?: AdminFeature[] | null;
}

/** Admin: by feature, always for the whole school. Parent: nothing. */
function scopesWithoutSections(user: ScopeSource): Scopes {
  const features = featuresOf(user);
  const when = (allowed: boolean) => (allowed ? FULL_SCOPE : NO_SCOPE);
  return {
    isSuperAdmin: user.role === 'ADMIN' && user.isSuperAdmin === true,
    features,
    permissions: [],
    attendanceScope: when(features.includes('ATTENDANCE')),
    feeScope: when(features.includes('FEES')),
    studentScope: when(seesStudents(features)),
  };
}

/** Section ids of the classes named in a teacher's permissions (one query, only when needed). */
async function sectionsOfClasses(grants: PermissionGrant[]): Promise<ClassSections> {
  const classIds = [...new Set(grants.flatMap((g) => (g.allClasses ? [] : g.classIds)))];
  if (classIds.length === 0) return new Map();
  const classes = await SchoolClass.find({ _id: { $in: classIds } }, { sections: 1 }).lean();
  return new Map(classes.map((c) => [c._id, c.sections.map((s) => s._id)]));
}

/** The scopes for a user: by feature for an Admin, by section for a teacher, none for a parent. */
export async function userScopes(user: ScopeSource): Promise<Scopes> {
  if (user.role !== 'TEACHER') return scopesWithoutSections(user);
  const grants = user.permissions ?? [];
  const classSections = await sectionsOfClasses(grants);
  const attendanceScope = scopeFor('ATTENDANCE', user.assignedSectionIds, grants, classSections);
  const feeScope = scopeFor('FEES', user.assignedSectionIds, grants, classSections);
  return {
    isSuperAdmin: false,
    features: [],
    permissions: grants.map((g) => g.key),
    attendanceScope,
    feeScope,
    studentScope: studentScopeFor(grants, attendanceScope, feeScope),
  };
}

/** Visitors, admissions and certificates are for any student of the school. */
const studentScopeFor = (
  grants: PermissionGrant[],
  attendanceScope: SectionScope,
  feeScope: SectionScope,
): SectionScope =>
  grants.some((g) => ['VISITORS', 'ADMISSION', 'CERTIFICATES'].includes(g.key))
    ? FULL_SCOPE
    : unionScope(attendanceScope, feeScope);

/**
 * The same scopes without the database, for scripts and tests: classes chosen in a
 * permission are not turned into sections ("all classes" still is).
 */
export function staticScopes(user: ScopeSource): Scopes {
  if (user.role !== 'TEACHER') return scopesWithoutSections(user);
  const grants = user.permissions ?? [];
  const attendanceScope = scopeFor('ATTENDANCE', user.assignedSectionIds, grants, new Map());
  const feeScope = scopeFor('FEES', user.assignedSectionIds, grants, new Map());
  return {
    isSuperAdmin: false,
    features: [],
    permissions: grants.map((g) => g.key),
    attendanceScope,
    feeScope,
    studentScope: studentScopeFor(grants, attendanceScope, feeScope),
  };
}

/**
 * Verifies the Bearer access token and loads the user on every request, so role and
 * permission changes and deactivation take effect immediately.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new AppError('UNAUTHORIZED', 'Please log in.');
  }
  const userId = await verifyAccessToken(header.slice('Bearer '.length));

  const user = await User.findById(userId)
    .select(
      'username fullName role deviceCode assignedSectionIds studentIds permissions isActive isSuperAdmin adminFeatures',
    )
    .lean();
  if (!user?.isActive) {
    throw new AppError('UNAUTHORIZED', 'Your account is not active. Please log in again.');
  }

  req.user = {
    id: user._id,
    username: user.username,
    fullName: user.fullName,
    role: user.role,
    deviceCode: user.deviceCode,
    assignedSectionIds: user.assignedSectionIds,
    studentIds: user.studentIds ?? [],
    ...(await userScopes(user)),
  };
  next();
};

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      throw new AppError('FORBIDDEN', 'You do not have permission to do this.');
    }
    next();
  };
}

/** The logged-in user. Use only on routes behind requireAuth. */
export function authUser(req: Request): AuthUser {
  if (!req.user) throw new AppError('UNAUTHORIZED', 'Please log in.');
  return req.user;
}
