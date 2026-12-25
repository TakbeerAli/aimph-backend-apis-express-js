/**
 * Marks an existing Admin as the Super Admin (or takes it away again).
 *
 *   npm run make-super-admin -- --username admin
 *   npm run make-super-admin -- --username admin --remove
 *
 * A Super Admin has every feature and is the only one who can create Admins and choose their
 * features. This cannot be done from the app on purpose. The same can be done by hand in the
 * database: set `isSuperAdmin: true` on the user.
 */
import { parseArgs } from 'node:util';
import { env } from '../src/config/env.js';
import { writeAudit } from '../src/common/audit.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { withTransaction } from '../src/db/transaction.js';
import { User } from '../src/modules/users/users.model.js';
import { username } from '../src/modules/users/users.schemas.js';

/* eslint-disable no-console -- CLI output */

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { username: { type: 'string' }, remove: { type: 'boolean', default: false } },
  });
  const name = username.parse(values.username);
  await connectDb(env.MONGODB_URI);
  try {
    await withTransaction(async (session) => {
      const user = await User.findOne({ username: name, role: 'ADMIN' }).session(session);
      if (!user) throw new Error(`No Admin has the username "${name}".`);
      if (!user.isActive) throw new Error(`"${name}" is switched off.`);
      user.isSuperAdmin = !values.remove;
      if (user.isSuperAdmin) user.adminFeatures = null;
      await user.save({ session });
      await writeAudit(session, {
        action: 'SUPER_ADMIN_SET',
        userId: null,
        entity: 'user',
        entityId: user._id,
        after: { isSuperAdmin: user.isSuperAdmin },
        reason: 'scripts/make-super-admin.ts',
      });
    });
    console.log(`"${name}" is ${values.remove ? 'no longer' : 'now'} a Super Admin.`);
  } finally {
    await disconnectDb();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
