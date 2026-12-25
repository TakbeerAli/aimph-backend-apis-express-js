import { Router, type Request, type Response } from 'express';
import { authUser } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteComplaint } from '../deletions/deletions.service.js';
import type { ComplaintStatus } from './complaints.model.js';
import {
  complaintIdParams,
  createComplaintBody,
  listComplaintsQuery,
  replyBody,
  staffReplyBody,
  statusBody,
  type CreateComplaintInput,
  type ListComplaintsQuery,
  type StaffReplyInput,
} from './complaints.schemas.js';
import {
  changeStatus,
  createComplaint,
  getParentComplaint,
  getStaffComplaint,
  listParentComplaints,
  listStaffComplaints,
  parentReply,
  staffReply,
} from './complaints.service.js';

type IdReq = Request<{ id: string }>;

/** /complaints: Admin (all) and teachers (their sections). Mounted behind the staff guard. */
export const complaintsRouter = Router();

complaintsRouter.get(
  '/',
  validate({ query: listComplaintsQuery }),
  async (req: Request, res: Response) => {
    const query = req.query as unknown as ListComplaintsQuery;
    sendData(res, await listStaffComplaints(authUser(req), query));
  },
);

complaintsRouter.get(
  '/:id',
  validate({ params: complaintIdParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await getStaffComplaint(authUser(req), req.params.id));
  },
);

complaintsRouter.post(
  '/:id/replies',
  validate({ params: complaintIdParams, body: staffReplyBody }),
  async (req: IdReq, res: Response) => {
    sendData(res, await staffReply(authUser(req), req.params.id, req.body as StaffReplyInput));
  },
);

complaintsRouter.patch(
  '/:id/status',
  validate({ params: complaintIdParams, body: statusBody }),
  async (req: IdReq, res: Response) => {
    const { status } = req.body as { status: ComplaintStatus };
    sendData(res, await changeStatus(authUser(req), req.params.id, status));
  },
);

complaintsRouter.delete('/:id', ...superAdminDelete(deleteComplaint));

/** /parent/complaints: a parent's own complaints. Mounted inside the parent router. */
export const parentComplaintsRouter = Router();

parentComplaintsRouter.get(
  '/',
  validate({ query: listComplaintsQuery }),
  async (req: Request, res: Response) => {
    const query = req.query as unknown as ListComplaintsQuery;
    sendData(res, await listParentComplaints(authUser(req), query));
  },
);

parentComplaintsRouter.post(
  '/',
  validate({ body: createComplaintBody }),
  async (req: Request, res: Response) => {
    sendData(res, await createComplaint(authUser(req), req.body as CreateComplaintInput), 201);
  },
);

parentComplaintsRouter.get(
  '/:id',
  validate({ params: complaintIdParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await getParentComplaint(authUser(req), req.params.id));
  },
);

parentComplaintsRouter.post(
  '/:id/replies',
  validate({ params: complaintIdParams, body: replyBody }),
  async (req: IdReq, res: Response) => {
    const { message } = req.body as { message: string };
    sendData(res, await parentReply(authUser(req), req.params.id, message));
  },
);
