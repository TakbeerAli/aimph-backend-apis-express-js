import { Router, type Request, type Response } from 'express';
import { requirePermission } from '../../common/permissions.js';
import { authUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import {
  createEntryBody,
  entryIdParams,
  monthEntriesQuery,
  updateEntryBody,
  yearSummaryQuery,
  type CreateEntryInput,
  type UpdateEntryInput,
} from './expenses.schemas.js';
import {
  createEntry,
  deleteEntry,
  monthEntries,
  updateEntry,
  yearSummary,
} from './expenses.service.js';

type IdReq = Request<{ id: string }>;

/** /expenses: the Income & Expense book. Admin only. */
export const expensesRouter = Router();
expensesRouter.use(requirePermission('EXPENSES'));

expensesRouter.get(
  '/',
  validate({ query: monthEntriesQuery }),
  async (req: Request, res: Response) => {
    const { month } = req.query as unknown as { month: string };
    sendData(res, await monthEntries(month));
  },
);

expensesRouter.get(
  '/summary',
  validate({ query: yearSummaryQuery }),
  async (req: Request, res: Response) => {
    const { year } = req.query as unknown as { year: number };
    sendData(res, await yearSummary(year));
  },
);

expensesRouter.post(
  '/',
  validate({ body: createEntryBody }),
  async (req: Request, res: Response) => {
    sendData(res, await createEntry(authUser(req), req.body as CreateEntryInput), 201);
  },
);

expensesRouter.patch(
  '/:id',
  validate({ params: entryIdParams, body: updateEntryBody }),
  async (req: IdReq, res: Response) => {
    sendData(res, await updateEntry(authUser(req), req.params.id, req.body as UpdateEntryInput));
  },
);

expensesRouter.delete(
  '/:id',
  validate({ params: entryIdParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await deleteEntry(authUser(req), req.params.id));
  },
);
