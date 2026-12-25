import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { withTransaction } from '../../db/transaction.js';
import { parsePhone, phoneDigits } from '../../common/utils/phone.js';
import { PushDevice } from '../notifications/devices.model.js';
import { MAX_PARENT_SESSIONS, User, type UserDoc } from '../users/users.model.js';
import type { ChangePasswordInput, LoginInput } from './auth.schemas.js';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password.js';
import { hashToken, issueTokens, verifyRefreshToken, type TokenPair } from './tokens.js';

export interface LoginResult extends TokenPair {
  user: UserDoc;
}

const invalidLogin = () =>
  new AppError('UNAUTHORIZED', 'Wrong username, password or device. Please try again.');

const sessionEnded = () =>
  new AppError('UNAUTHORIZED', 'Your session has ended. Please log in again.');

/**
 * Parents sign in with their phone number in any form (0345-1112233, +92 345 1112233);
 * their username is its digits (923451112233). Staff usernames are used as typed.
 */
async function findForLogin(username: string) {
  const found = await User.findOne({ username }).select('+passwordHash');
  if (found || !/^[+\d][\d\s()-]{6,}$/.test(username)) return found;
  const parsed = parsePhone(username);
  return parsed
    ? User.findOne({ username: phoneDigits(parsed.number), role: 'PARENT' }).select('+passwordHash')
    : null;
}

export async function login(input: LoginInput): Promise<LoginResult> {
  const found = await findForLogin(input.username);
  const passwordOk = found
    ? await verifyPassword(input.password, found.passwordHash)
    : await verifyAgainstDummy(input.password);

  const failure = !found
    ? 'UNKNOWN_USER'
    : !passwordOk
      ? 'WRONG_PASSWORD'
      : !found.isActive
        ? 'INACTIVE'
        : input.deviceCode !== undefined && found.deviceCode !== input.deviceCode
          ? 'DEVICE_MISMATCH'
          : null;

  if (failure || !found) {
    // Not in a transaction: the failed attempt must be recorded even though we throw.
    await writeAudit(null, {
      action: 'LOGIN_FAILED',
      userId: found?._id ?? null,
      entity: 'user',
      entityId: found?._id ?? null,
      ...(input.deviceCode && { deviceCode: input.deviceCode }),
      after: { username: input.username },
      reason: failure ?? 'UNKNOWN_USER',
    });
    throw invalidLogin();
  }

  const tokens = await issueTokens(found._id);
  const user = await withTransaction(async (session) => {
    const user = await User.findById(found._id).session(session);
    if (!user) throw invalidLogin();
    if (user.role === 'PARENT') {
      // Mother and father may share a login: keep the newest few phones signed in.
      await User.updateOne(
        { _id: user._id },
        {
          $push: {
            sessionHashes: {
              $each: [hashToken(tokens.refreshToken)],
              $slice: -MAX_PARENT_SESSIONS,
            },
          },
          $set: { lastLoginAt: new Date() },
        },
        { session },
      );
    } else {
      user.refreshTokenHash = hashToken(tokens.refreshToken);
      user.lastLoginAt = new Date();
      await user.save({ session });
      // Staff are signed in on one phone: the previous one gets no more notifications.
      await PushDevice.deleteMany({ userId: user._id }, { session });
    }
    await writeAudit(session, {
      action: 'LOGIN',
      userId: user._id,
      entity: 'user',
      entityId: user._id,
      deviceCode: user.deviceCode,
    });
    return user;
  });

  return { ...tokens, user };
}

/**
 * Swaps a valid refresh token for a new pair. The stored hash is replaced atomically, so each
 * refresh token works exactly once. Presenting an old (already used) token revokes the session.
 */
export async function refresh(refreshToken: string): Promise<TokenPair> {
  const userId = await verifyRefreshToken(refreshToken);
  const presentedHash = hashToken(refreshToken);
  const tokens = await issueTokens(userId);

  const outcome = await withTransaction(async (session) => {
    const rotated = await User.findOneAndUpdate(
      { _id: userId, isActive: true, refreshTokenHash: presentedHash },
      { $set: { refreshTokenHash: hashToken(tokens.refreshToken) } },
      { session },
    );
    if (rotated) return 'ROTATED';

    const rotatedParent = await User.findOneAndUpdate(
      { _id: userId, isActive: true, sessionHashes: presentedHash },
      { $set: { 'sessionHashes.$': hashToken(tokens.refreshToken) } },
      { session },
    );
    if (rotatedParent) return 'ROTATED';

    // Signed by us but not the current token: reused, logged out, or user inactive.
    const revoked = await User.updateOne(
      { _id: userId, refreshTokenHash: { $ne: null } },
      { $set: { refreshTokenHash: null } },
      { session },
    );
    return revoked.modifiedCount > 0 ? 'REVOKED' : 'NONE';
  });

  if (outcome === 'ROTATED') return tokens;
  if (outcome === 'REVOKED') {
    logger.warn({ userId }, 'Refresh token reuse detected; session revoked');
  }
  throw sessionEnded();
}

/** Parents: signs out only this phone when the app sends its refresh token, else all phones. */
export async function logout(
  user: AuthUser,
  refreshToken?: string,
  pushToken?: string,
): Promise<void> {
  await withTransaction(async (session) => {
    const update =
      user.role === 'PARENT'
        ? refreshToken
          ? { $pull: { sessionHashes: hashToken(refreshToken) } }
          : { $set: { sessionHashes: [] } }
        : { $set: { refreshTokenHash: null } };
    await User.updateOne({ _id: user.id }, update, { session });
    // The phone that leaves gets no more notifications.
    const onlyThisPhone = user.role === 'PARENT' && refreshToken;
    if (pushToken || !onlyThisPhone) {
      await PushDevice.deleteMany(
        { userId: user.id, ...(onlyThisPhone && { _id: pushToken }) },
        { session },
      );
    }
  });
}

export async function me(user: AuthUser): Promise<UserDoc> {
  const found = await User.findById(user.id);
  if (!found) throw new AppError('UNAUTHORIZED', 'Please log in.');
  return found;
}

/** Changes the password and returns a fresh token pair, so this phone stays logged in. */
export async function changePassword(
  authUser: AuthUser,
  input: ChangePasswordInput,
): Promise<TokenPair> {
  const current = await User.findById(authUser.id).select('+passwordHash');
  if (!current || !(await verifyPassword(input.currentPassword, current.passwordHash))) {
    throw new AppError('VALIDATION_ERROR', 'Current password is incorrect.');
  }

  const [passwordHash, tokens] = await Promise.all([
    hashPassword(input.newPassword),
    issueTokens(authUser.id),
  ]);

  await withTransaction(async (session) => {
    const user = await User.findById(authUser.id).session(session);
    if (!user) throw new AppError('UNAUTHORIZED', 'Please log in.');
    user.passwordHash = passwordHash;
    if (user.role === 'PARENT') {
      // Other phones on the family login must sign in again with the new password.
      user.sessionHashes = [hashToken(tokens.refreshToken)];
      // Their own password is private: the Admin can only make a new one.
      user.portalPassword = null;
    } else {
      user.refreshTokenHash = hashToken(tokens.refreshToken);
    }
    user.mustChangePassword = false;
    await user.save({ session });
    await writeAudit(session, {
      action: 'PASSWORD_CHANGE',
      userId: user._id,
      entity: 'user',
      entityId: user._id,
    });
  });
  return tokens;
}
