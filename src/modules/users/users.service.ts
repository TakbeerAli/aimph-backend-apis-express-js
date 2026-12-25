import type { ClientSession } from 'mongoose';
import { diffFields, writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import { userScopes, type AuthUser } from '../../common/middleware/auth.js';
import { hasFeature, type PermissionGrant } from '../../common/permissions.js';
import { seal } from '../../common/secretBox.js';
import {
  pageResult,
  skipFor,
  toMongoSort,
  type PageResult,
} from '../../common/utils/pagination.js';
import { allocateSyncSeq } from '../../db/counters.js';
import { withTransaction } from '../../db/transaction.js';
import { hashPassword } from '../auth/password.js';
import { SchoolClass } from '../classes/classes.model.js';
import { User, type UserDoc } from './users.model.js';
import type { CreateTeacherInput, ListUsersQuery, UpdateTeacherInput } from './users.schemas.js';

async function findUserOrThrow(id: string, session: ClientSession): Promise<UserDoc> {
  const user = await User.findById(id).session(session);
  if (!user || user.isDeleted) throw new AppError('NOT_FOUND', 'User not found.');
  return user;
}

const STAFF = { role: { $ne: 'PARENT' as const } };

export async function listUsers(query: ListUsersQuery): Promise<PageResult<UserDoc>> {
  const [items, total] = await Promise.all([
    // Parent logins are managed from each student's profile, not the staff list.
    User.find(STAFF).sort(toMongoSort(query.sort)).skip(skipFor(query)).limit(query.limit),
    User.countDocuments(STAFF),
  ]);
  return pageResult(items, total, query);
}

/* ---------- Sections ---------- */

export interface SectionInfo {
  classId: string;
  sectionId: string;
  /** "5-A" (the class short name when it has one). */
  label: string;
}

/** Every active section of every active class, in class order. */
export async function activeSections(session?: ClientSession | null): Promise<SectionInfo[]> {
  const classes = await SchoolClass.find({ isActive: true })
    .sort({ sortOrder: 1 })
    .session(session ?? null);
  return classes.flatMap((cls) =>
    cls.sections
      .filter((s) => s.isActive)
      .map((s) => ({
        classId: cls._id,
        sectionId: s._id,
        label: `${cls.shortName ?? cls.name}-${s.name}`,
      })),
  );
}

/** Rejects ids that are not active sections. */
async function assertSectionsExist(sectionIds: string[], session: ClientSession) {
  if (sectionIds.length === 0) return;
  const known = new Set((await activeSections(session)).map((s) => s.sectionId));
  if (sectionIds.some((id) => !known.has(id))) {
    throw new AppError('VALIDATION_ERROR', 'One or more sections do not exist or are not active.');
  }
}

/**
 * A section belongs to at most one active teacher. Throws SECTION_ALREADY_ASSIGNED naming the
 * section and its teacher.
 */
async function assertSectionsFree(
  sectionIds: string[],
  exceptUserId: string | null,
  session: ClientSession,
): Promise<void> {
  if (sectionIds.length === 0) return;
  const owner = await User.findOne(
    {
      role: 'TEACHER',
      isActive: true,
      assignedSectionIds: { $in: sectionIds },
      ...(exceptUserId && { _id: { $ne: exceptUserId } }),
    },
    { fullName: 1, assignedSectionIds: 1 },
  ).session(session);
  if (!owner) return;
  const takenId = sectionIds.find((id) => owner.assignedSectionIds.includes(id));
  const label =
    (await activeSections(session)).find((s) => s.sectionId === takenId)?.label ?? 'A section';
  throw new AppError(
    'SECTION_ALREADY_ASSIGNED',
    `${label} is already assigned to ${owner.fullName}. Remove it from that teacher first.`,
    { sectionId: takenId, section: label, teacherId: owner._id, teacher: owner.fullName },
  );
}

/**
 * Whose account this Admin may change: teachers with TEACHERS, portal logins with
 * PARENT_LOGINS, other Admins only as Super Admin, and a Super Admin never (they change
 * their own password themselves). Without this a limited Admin could take over any account.
 */
function assertMayManage(actor: AuthUser, target: UserDoc): void {
  const allowed =
    target.role === 'ADMIN'
      ? actor.isSuperAdmin && !target.isSuperAdmin
      : hasFeature(actor, target.role === 'TEACHER' ? 'TEACHERS' : 'PARENT_LOGINS');
  if (!allowed) throw new AppError('FORBIDDEN', 'You cannot change this account.');
}

/* ---------- Teachers ---------- */

/** Every class named in the permissions must exist. */
async function assertClassesExist(grants: PermissionGrant[], session: ClientSession) {
  const ids = [...new Set(grants.flatMap((g) => g.classIds))];
  if (ids.length === 0) return;
  const found = await SchoolClass.countDocuments({ _id: { $in: ids } }).session(session);
  if (found !== ids.length) {
    throw new AppError('VALIDATION_ERROR', 'A chosen class does not exist.');
  }
}

/**
 * The sections whose students a teacher's phone keeps: their own sections plus the classes
 * of their attendance and fee permissions (every section when one is for all classes).
 */
async function phoneSections(user: {
  role: AuthUser['role'];
  assignedSectionIds: string[];
  permissions: PermissionGrant[];
}): Promise<string[]> {
  const { studentScope } = await userScopes(user);
  if (!studentScope.all) return studentScope.sectionIds;
  const classes = await SchoolClass.find({}, { sections: 1 }).lean();
  return classes.flatMap((c) => c.sections.map((sec) => sec._id));
}

/** A plain copy of a role (no Mongoose internals), for audit records. */
const plainGrant = (g: PermissionGrant): PermissionGrant => ({
  key: g.key,
  allClasses: g.allClasses,
  classIds: [...g.classIds],
});

export interface TeacherList {
  items: UserDoc[];
  /** Active sections no active teacher has: only the Admin can collect or mark there. */
  unassignedSections: SectionInfo[];
}

export async function listTeachers(): Promise<TeacherList> {
  const [items, sections] = await Promise.all([
    User.find({ role: 'TEACHER', isDeleted: { $ne: true } }).sort({ isActive: -1, deviceCode: 1 }),
    activeSections(),
  ]);
  const taken = new Set(items.filter((t) => t.isActive).flatMap((t) => t.assignedSectionIds));
  return { items, unassignedSections: sections.filter((s) => !taken.has(s.sectionId)) };
}

/** Next free teacher phone code: T01, T02 … (T100 after T99). */
async function nextTeacherCode(session: ClientSession): Promise<string> {
  const users = await User.find({ deviceCode: /^T\d+$/ }, { deviceCode: 1 }).session(session);
  const max = users.reduce((n, u) => Math.max(n, Number(u.deviceCode.slice(1))), 0);
  return `T${String(max + 1).padStart(2, '0')}`;
}

/** Admin creates a teacher; the phone code is given automatically. */
export async function createTeacher(admin: AuthUser, input: CreateTeacherInput): Promise<UserDoc> {
  const passwordHash = await hashPassword(input.password);
  return withTransaction(async (session) => {
    await assertSectionsExist(input.assignedSectionIds, session);
    await assertSectionsFree(input.assignedSectionIds, null, session);
    await assertClassesExist(input.permissions, session);
    const [user] = await User.create(
      [
        {
          fullName: input.fullName,
          username: input.username,
          passwordHash,
          role: 'TEACHER',
          deviceCode: await nextTeacherCode(session),
          phone: input.phone ?? null,
          assignedSectionIds: input.assignedSectionIds,
          permissions: input.permissions,
          // The Admin chose this password, so the teacher replaces it at first sign-in.
          mustChangePassword: true,
          createdBy: admin.id,
        },
      ],
      { session },
    );
    if (!user) throw new Error('User was not created');
    await writeAudit(session, {
      action: 'TEACHER_CREATE',
      userId: admin.id,
      entity: 'user',
      entityId: user._id,
      after: {
        fullName: user.fullName,
        username: user.username,
        role: user.role,
        deviceCode: user.deviceCode,
        assignedSectionIds: user.assignedSectionIds,
        permissions: user.permissions,
      },
    });
    return user;
  });
}

export async function updateTeacher(
  admin: AuthUser,
  id: string,
  input: UpdateTeacherInput,
): Promise<UserDoc> {
  if (id === admin.id && input.isActive === false) {
    throw new AppError('VALIDATION_ERROR', 'You cannot deactivate your own account.');
  }
  return withTransaction(async (session) => {
    const user = await findUserOrThrow(id, session);
    assertMayManage(admin, user);
    if ((input.assignedSectionIds || input.permissions) && user.role !== 'TEACHER') {
      throw new AppError('VALIDATION_ERROR', 'Only teachers have sections and permissions.');
    }
    if (input.permissions) await assertClassesExist(input.permissions, session);
    const sections = input.assignedSectionIds ?? user.assignedSectionIds;
    if (input.assignedSectionIds) {
      await assertSectionsExist(input.assignedSectionIds, session);
    }
    // Checked when sections change, and when a teacher is turned back on.
    const staysActive = input.isActive ?? user.isActive;
    if (user.role === 'TEACHER' && staysActive && (input.assignedSectionIds || !user.isActive)) {
      await assertSectionsFree(sections, user._id, session);
    }

    const before = {
      fullName: user.fullName,
      isActive: user.isActive,
      phone: user.phone,
      assignedSectionIds: [...user.assignedSectionIds],
      permissions: user.permissions.map(plainGrant),
    };

    if (input.assignedSectionIds || input.permissions) {
      // The teacher's phone keeps the students of these sections: tell it what changed.
      const permissionsAfter = input.permissions ?? before.permissions;
      const [had, has] = await Promise.all([
        phoneSections({ role: user.role, ...before }),
        phoneSections({
          role: user.role,
          assignedSectionIds: sections,
          permissions: permissionsAfter,
        }),
      ]);
      const added = has.filter((s) => !had.includes(s));
      const removed = had.filter((s) => !has.includes(s));
      if (added.length > 0 || removed.length > 0) {
        // A number between the phone's last pull and this change, so the next pull sees it.
        const seq = await allocateSyncSeq(1, session);
        if (added.length > 0) user.sectionsAddedSeq = seq;
        user.revokedSections = [
          ...user.revokedSections.filter((r) => !has.includes(r.sectionId)),
          ...removed.map((sectionId) => ({ sectionId, seq })),
        ].slice(-100);
      }
    }

    user.set({
      ...(input.fullName !== undefined && { fullName: input.fullName }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
      ...(input.phone !== undefined && { phone: input.phone }),
      ...(input.assignedSectionIds && { assignedSectionIds: input.assignedSectionIds }),
      ...(input.permissions && { permissions: input.permissions }),
    });
    // A deactivated user is logged out everywhere.
    if (input.isActive === false) user.refreshTokenHash = null;
    await user.save({ session });

    const after = {
      fullName: user.fullName,
      isActive: user.isActive,
      phone: user.phone,
      assignedSectionIds: [...user.assignedSectionIds],
      permissions: user.permissions.map(plainGrant),
    };
    const sectionsChanged =
      JSON.stringify(before.assignedSectionIds) !== JSON.stringify(after.assignedSectionIds);
    const permissionsChanged =
      JSON.stringify(before.permissions) !== JSON.stringify(after.permissions);
    await writeAudit(session, {
      action: sectionsChanged
        ? 'SECTIONS_ASSIGN'
        : permissionsChanged
          ? 'PERMISSIONS_ASSIGN'
          : 'TEACHER_UPDATE',
      userId: admin.id,
      entity: 'user',
      entityId: user._id,
      ...diffFields(before, after),
    });
    return user;
  });
}

/** Takes a deleted section away from every teacher (their phones drop its data). */
export async function unassignSection(sectionId: string, session: ClientSession): Promise<void> {
  const owners = await User.find({ assignedSectionIds: sectionId }).session(session);
  for (const owner of owners) {
    owner.assignedSectionIds = owner.assignedSectionIds.filter((s) => s !== sectionId);
    owner.revokedSections.push({ sectionId, seq: await allocateSyncSeq(1, session) });
    await owner.save({ session });
  }
}

/**
 * Sets a new password and logs the user out. They sign in with it once and are then asked to
 * choose their own (mustChangePassword).
 */
export async function resetPassword(
  admin: AuthUser,
  id: string,
  newPassword: string,
): Promise<void> {
  const passwordHash = await hashPassword(newPassword);
  await withTransaction(async (session) => {
    const user = await findUserOrThrow(id, session);
    assertMayManage(admin, user);
    user.passwordHash = passwordHash;
    user.refreshTokenHash = null;
    user.mustChangePassword = true;
    if (user.role === 'PARENT') {
      user.sessionHashes = [];
      user.mustChangePassword = false;
      user.portalPassword = seal(newPassword);
    }
    await user.save({ session });
    await writeAudit(session, {
      action: 'PASSWORD_RESET',
      userId: admin.id,
      entity: 'user',
      entityId: user._id,
    });
  });
}

/** Clears the refresh token, e.g. for a lost phone. */
export async function signOutUser(admin: AuthUser, id: string): Promise<void> {
  await withTransaction(async (session) => {
    const user = await findUserOrThrow(id, session);
    assertMayManage(admin, user);
    user.refreshTokenHash = null;
    await user.save({ session });
    await writeAudit(session, {
      action: 'USER_SIGN_OUT',
      userId: admin.id,
      entity: 'user',
      entityId: user._id,
    });
  });
}
