import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import { monthQuery } from '../attendance/attendance.schemas.js';
import { childAttendance, childFees, listChildren } from './parents.service.js';
import { parentComplaintsRouter } from '../complaints/complaints.routes.js';

const childParams = z.object({ id: z.string().min(1).max(64) });

// Mounted behind requireAuth + requireRole('PARENT') in app.ts.
export const parentRouter = Router();

// A parent's complaints (they can write to the school, so not read-only).
parentRouter.use('/complaints', parentComplaintsRouter);

parentRouter.get('/children', async (req: Request, res: Response) => {
  sendData(res, await listChildren(authUser(req)));
});

parentRouter.get(
  '/children/:id/fees',
  validate({ params: childParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await childFees(authUser(req), req.params.id));
  },
);

parentRouter.get(
  '/children/:id/attendance',
  validate({ params: childParams, query: monthQuery }),
  async (req: Request<{ id: string }>, res: Response) => {
    const { month } = req.query as unknown as { month: string };
    sendData(res, await childAttendance(authUser(req), req.params.id, month));
  },
);
