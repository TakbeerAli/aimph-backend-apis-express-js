import { logger } from '../../common/logger.js';
import { User } from '../users/users.model.js';
import { PushDevice } from './devices.model.js';
import { pushTransport, type PushChannel } from './fcm.js';
import type { Text } from './messages.js';

export interface Notice {
  text: Text;
  channel: PushChannel;
  data: Record<string, string>;
}

/** Phones messaged at the same time. */
const CONCURRENCY = 20;

const running = new Set<Promise<void>>();

/**
 * Runs a notification after the answer has gone out. It can never slow down or fail the work
 * it reports (a payment stays saved when Firebase is down), and does nothing when push is off.
 */
export function inBackground(task: () => Promise<void>): void {
  if (!pushTransport()) return;
  const job = task()
    .catch((err: unknown) => {
      logger.error({ err }, 'Push notification failed');
    })
    .finally(() => running.delete(job));
  running.add(job);
}

/** Waits until every notification started so far has been sent (tests, shutdown). */
export async function pushSettled(): Promise<void> {
  while (running.size > 0) await Promise.all(running);
}

/**
 * Sends to the phones of these users, each in the phone's own language. People who were
 * signed out or switched off by the Admin get nothing, even if their phone is still listed.
 */
export async function send(notices: { userId: string; notice: Notice }[]): Promise<void> {
  const transport = pushTransport();
  if (!transport || notices.length === 0) return;
  const users = await User.find(
    {
      _id: { $in: [...new Set(notices.map((n) => n.userId))] },
      isActive: true,
      $or: [{ refreshTokenHash: { $ne: null } }, { 'sessionHashes.0': { $exists: true } }],
    },
    { _id: 1 },
  ).lean();
  const devices = await PushDevice.find({ userId: { $in: users.map((u) => u._id) } }).lean();

  const queue = notices.flatMap(({ userId, notice }) =>
    devices.filter((d) => d.userId === userId).map((device) => ({ device, notice })),
  );
  const gone = new Set<string>();
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { device, notice } = item;
      if (gone.has(device._id)) continue;
      try {
        const outcome = await transport(device._id, {
          ...notice.text(device.language),
          channel: notice.channel,
          data: notice.data,
        });
        if (outcome === 'GONE') gone.add(device._id);
      } catch (err) {
        // One phone failing (timeout) must not stop the others.
        logger.warn({ err }, 'Push notification not sent');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  if (gone.size > 0) await PushDevice.deleteMany({ _id: { $in: [...gone] } });
}

/** One notice per child, to every parent login that has the child. */
export async function sendToParents(
  notices: { studentId: string; notice: Notice }[],
): Promise<void> {
  const parents = await User.find(
    { role: 'PARENT', studentIds: { $in: notices.map((n) => n.studentId) } },
    { studentIds: 1 },
  ).lean();
  await send(
    notices.flatMap(({ studentId, notice }) =>
      parents
        .filter((p) => p.studentIds.includes(studentId))
        .map((p) => ({ userId: p._id, notice })),
    ),
  );
}
