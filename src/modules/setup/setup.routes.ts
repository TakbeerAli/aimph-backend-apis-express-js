import { Router, type Request, type Response } from 'express';
import { requireFeature } from '../../common/permissions.js';
import { sendData } from '../../common/respond.js';
import { setupStatus } from './setup.service.js';

// Mounted behind requireAuth in app.ts. Admin only: the set-up checklist on Admin Home.
export const setupRouter = Router();

setupRouter.get('/status', requireFeature('SETTINGS'), async (_req: Request, res: Response) => {
  sendData(res, await setupStatus());
});
