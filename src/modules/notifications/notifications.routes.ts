import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authUser, type AuthUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import { PUSH_LANGUAGES, PushDevice } from './devices.model.js';

export const registerDeviceBody = z.object({
  token: z.string().trim().min(20).max(4096),
  language: z.enum(PUSH_LANGUAGES).default('en'),
});
type RegisterDeviceInput = z.infer<typeof registerDeviceBody>;

/** Remembers this phone for the signed-in user (a phone belongs to its last user). */
async function registerDevice(user: AuthUser, input: RegisterDeviceInput): Promise<void> {
  await PushDevice.updateOne(
    { _id: input.token },
    { $set: { userId: user.id, language: input.language } },
    { upsert: true },
  );
  // Staff are signed in on one phone at a time; a family login may be on several.
  if (user.role !== 'PARENT') {
    await PushDevice.deleteMany({ userId: user.id, _id: { $ne: input.token } });
  }
}

// Mounted behind requireAuth in app.ts, for every role (parents too).
export const notificationsRouter = Router();

notificationsRouter.put(
  '/device',
  validate({ body: registerDeviceBody }),
  async (req: Request, res: Response) => {
    await registerDevice(authUser(req), req.body as RegisterDeviceInput);
    sendData(res, { ok: true });
  },
);
