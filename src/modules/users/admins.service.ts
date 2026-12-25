import type { ClientSession } from 'mongoose';
import { diffFields, writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { allocateSyncSeq } from '../../db/counters.js';
import { withTransaction } from '../../db/transaction.js';
import { hashPassword } from '../auth/password.js';
import type { CreateAdminInput, UpdateAdminInput } from './users.schemas.js';
import { User, type UserDoc } from './users.model.js';

/*
 * Admin accounts, managed by the Super Admin only. An Admin has every feature
 * (adminFeatures: null) or the chosen ones. The Super Admin himself is marked in the database
 * (scripts/make-super-admin.ts) and can never be changed from the app.
 */

/** Super Admins first, then by phone code. */
export function listAdmins(): Promise<UserDoc[]> {
  return User.find({ role: 'ADMIN', isDeleted: { $ne: true } }).sort({
    isSuperAdmin: -1,
    deviceCode: 1,
  });
}

/** Next free Admin code: A2, A3 … (the first Admin is A). It is part of receipt numbers. */
async function nextAdminCode(session: ClientSession): Promise<string> {
  const users = await User.find({ deviceCode: /^A\d+$/ }, { deviceCode: 1 }).session(session);
  const max = users.reduce((n, u) => Math.max(n, Number(u.deviceCode.slice(1))), 1);
  return `A${max + 1}`;
}

export async function createAdmin(actor: AuthUser, input: CreateAdminInput): Promise<UserDoc> {
  const passwordHash = await hashPassword(input.password);
  return withTransaction(async (session) => {
    const [user] = await User.create(
      [
        {
          fullName: input.fullName,
          username: input.username,
          passwordHash,
          role: 'ADMIN',
          deviceCode: await nextAdminCode(session),
          phone: input.phone ?? null,
          adminFeatures: input.features,
          mustChangePassword: true,
          createdBy: actor.id,
        },
      ],
      { session },
    );
    if (!user) throw new Error('Admin was not created');
    await writeAudit(session, {
      action: 'ADMIN_CREATE',
      userId: actor.id,
      entity: 'user',
      entityId: user._id,
      after: {
        fullName: user.fullName,
        username: user.username,
        deviceCode: user.deviceCode,
        adminFeatures: input.features,
      },
    });
    return user;
  });
}

export async function updateAdmin(
  actor: AuthUser,
  id: string,
  input: UpdateAdminInput,
): Promise<UserDoc> {
  return withTransaction(async (session) => {
    const user = await User.findOne({ _id: id, role: 'ADMIN', isDeleted: { $ne: true } }).session(
      session,
    );
    if (!user) throw new AppError('NOT_FOUND', 'Admin not found.');
    if (user.isSuperAdmin) {
      throw new AppError('FORBIDDEN', 'A Super Admin cannot be changed from the app.');
    }
    const fields = () => ({
      fullName: user.fullName,
      isActive: user.isActive,
      phone: user.phone,
      adminFeatures: user.adminFeatures ? [...user.adminFeatures] : null,
    });
    const before = fields();
    user.set({
      ...(input.fullName !== undefined && { fullName: input.fullName }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
      ...(input.phone !== undefined && { phone: input.phone }),
      ...(input.features !== undefined && { adminFeatures: input.features }),
    });
    const after = fields();
    if (JSON.stringify(before.adminFeatures) !== JSON.stringify(after.adminFeatures)) {
      // Their phone drops what it kept and pulls again with the new features.
      user.sectionsAddedSeq = await allocateSyncSeq(1, session);
    }
    // A switched-off Admin is logged out everywhere.
    if (input.isActive === false) user.refreshTokenHash = null;
    await user.save({ session });
    await writeAudit(session, {
      action: 'ADMIN_UPDATE',
      userId: actor.id,
      entity: 'user',
      entityId: user._id,
      ...diffFields(before, after),
    });
    return user;
  });
}
