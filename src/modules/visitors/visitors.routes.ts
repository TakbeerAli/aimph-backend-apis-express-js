import { Router, type Request, type Response } from 'express';
import { requirePermission } from '../../common/permissions.js';
import { authUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import {
  createVisitorBody,
  listVisitorsQuery,
  updateVisitorBody,
  visitorIdParams,
  type CreateVisitorInput,
  type ListVisitorsQuery,
  type UpdateVisitorInput,
} from './visitors.schemas.js';
import { createVisitor, deleteVisitor, listVisitors, updateVisitor } from './visitors.service.js';

type IdReq = Request<{ id: string }>;

/** /visitors: the visitor register. Admin only. */
export const visitorsRouter = Router();
visitorsRouter.use(requirePermission('VISITORS'));

visitorsRouter.get(
  '/',
  validate({ query: listVisitorsQuery }),
  async (req: Request, res: Response) => {
    sendData(res, await listVisitors(req.query as unknown as ListVisitorsQuery));
  },
);

visitorsRouter.post(
  '/',
  validate({ body: createVisitorBody }),
  async (req: Request, res: Response) => {
    sendData(res, await createVisitor(authUser(req), req.body as CreateVisitorInput), 201);
  },
);

visitorsRouter.patch(
  '/:id',
  validate({ params: visitorIdParams, body: updateVisitorBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await updateVisitor(authUser(req), req.params.id, req.body as UpdateVisitorInput),
    );
  },
);

visitorsRouter.delete(
  '/:id',
  validate({ params: visitorIdParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await deleteVisitor(authUser(req), req.params.id));
  },
);
