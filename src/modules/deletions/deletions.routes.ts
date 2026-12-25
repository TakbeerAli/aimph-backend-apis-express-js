import type { RequestHandler } from 'express';
import { z } from 'zod';
import { authUser, type AuthUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { requireSuperAdmin } from '../../common/permissions.js';
import { sendData } from '../../common/respond.js';
import type { DeleteResult } from './deletions.service.js';

const idParams = z.object({ id: z.string().min(1).max(64) });

/** The handlers of a Super Admin only `DELETE …/:id` route. */
export const superAdminDelete = (
  run: (actor: AuthUser, id: string) => Promise<DeleteResult>,
): RequestHandler<{ id: string }>[] => [
  requireSuperAdmin as RequestHandler<{ id: string }>,
  validate({ params: idParams }) as RequestHandler<{ id: string }>,
  async (req, res) => {
    sendData(res, await run(authUser(req as never), req.params.id));
  },
];
