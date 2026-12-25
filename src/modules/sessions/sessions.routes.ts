import { Router } from 'express';
import { z } from 'zod';
import { requireFeature } from '../../common/permissions.js';
import { validate } from '../../common/middleware/validate.js';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteSession } from '../deletions/deletions.service.js';
import * as controller from './sessions.controller.js';
import { createSessionBody } from './sessions.schemas.js';

// Mounted behind requireAuth in app.ts.
export const sessionsRouter = Router();

sessionsRouter.get('/', controller.list);
sessionsRouter.delete('/:id', ...superAdminDelete(deleteSession));
sessionsRouter.post(
  '/:id/set-current',
  requireFeature('SETTINGS'),
  validate({ params: z.object({ id: z.string().min(1).max(64) }) }),
  controller.setCurrent,
);
sessionsRouter.post(
  '/',
  requireFeature('SETTINGS'),
  validate({ body: createSessionBody }),
  controller.create,
);
