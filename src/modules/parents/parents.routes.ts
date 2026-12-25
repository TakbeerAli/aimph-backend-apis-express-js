import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import { monthQuery } from '../attendance/attendance.schemas.js';
import {
  childAttendance,
  childFees,
  childProfile,
  childResultCard,
  childResults,
  childTests,
  childVoucher,
  listChildren,
} from './parents.service.js';
import { parentComplaintsRouter } from '../complaints/complaints.routes.js';

const childParams = z.object({ id: z.string().min(1).max(64) });
const voucherParams = childParams.extend({ voucherId: z.string().min(1).max(64) });

const examParams = childParams.extend({ examId: z.string().min(1).max(64) });

// Mounted behind requireAuth + requireRole('PARENT') in app.ts.
export const parentRouter = Router();

// A parent's complaints (they can write to the school, so not read-only).
parentRouter.use('/complaints', parentComplaintsRouter);

parentRouter.get('/children', async (req: Request, res: Response) => {
  sendData(res, await listChildren(authUser(req)));
});

parentRouter.get(
  '/children/:id',
  validate({ params: childParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await childProfile(authUser(req), req.params.id));
  },
);

parentRouter.get(
  '/children/:id/vouchers/:voucherId',
  validate({ params: voucherParams }),
  async (req: Request<{ id: string; voucherId: string }>, res: Response) => {
    sendData(res, await childVoucher(authUser(req), req.params.id, req.params.voucherId));
  },
);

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

parentRouter.get(
  '/children/:id/tests',
  validate({ params: childParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await childTests(authUser(req), req.params.id));
  },
);

parentRouter.get(
  '/children/:id/results',
  validate({ params: childParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await childResults(authUser(req), req.params.id));
  },
);

parentRouter.get(
  '/children/:id/results/:examId',
  validate({ params: examParams }),
  async (req: Request<{ id: string; examId: string }>, res: Response) => {
    sendData(res, await childResultCard(authUser(req), req.params.id, req.params.examId));
  },
);
