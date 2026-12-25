import { Router, type Request, type Response } from 'express';
import { authUser, requireRole } from '../../common/middleware/auth.js';
import { requireFeature, requireSuperAdmin } from '../../common/permissions.js';
import { sendData } from '../../common/respond.js';
import { validate } from '../../common/middleware/validate.js';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteUser } from '../deletions/deletions.service.js';
import { createAdmin, listAdmins, updateAdmin } from './admins.service.js';
import * as controller from './users.controller.js';
import {
  createAdminBody,
  createTeacherBody,
  listUsersQuery,
  resetPasswordBody,
  updateAdminBody,
  updateTeacherBody,
  userIdParams,
  type CreateAdminInput,
  type UpdateAdminInput,
} from './users.schemas.js';

// Mounted behind requireAuth in app.ts. Every route here is Admin only. Whose password may be
// reset is checked in the service (assertMayManage).

/** /users: everyone's names and phone codes (e.g. "received by"), password reset, sign-out. */
export const usersRouter = Router();
usersRouter.use(requireRole('ADMIN'));
usersRouter.get('/', requireFeature('TEACHERS', 'PARENT_LOGINS', 'FEES'));
usersRouter.get('/', validate({ query: listUsersQuery }), controller.list);
usersRouter.post(
  '/:id/reset-password',
  validate({ params: userIdParams, body: resetPasswordBody }),
  controller.resetPassword,
);
usersRouter.post('/:id/sign-out', validate({ params: userIdParams }), controller.signOut);

// A teacher, an Admin or a portal login (never a Super Admin).
usersRouter.delete('/:id', ...superAdminDelete(deleteUser));

/** /teachers (TE-01): create teachers, assign sections, turn on/off. */
export const teachersRouter = Router();
teachersRouter.use(requireRole('ADMIN'));
// Names are shown in many places (who marked, who collected); changing needs the feature.
teachersRouter.get('/', controller.listTeachers);
teachersRouter.use(requireFeature('TEACHERS'));
teachersRouter.post('/', validate({ body: createTeacherBody }), controller.createTeacher);
teachersRouter.patch(
  '/:id',
  validate({ params: userIdParams, body: updateTeacherBody }),
  controller.updateTeacher,
);
teachersRouter.post(
  '/:id/reset-password',
  validate({ params: userIdParams, body: resetPasswordBody }),
  controller.resetPassword,
);
teachersRouter.post('/:id/sign-out', validate({ params: userIdParams }), controller.signOut);

/** /admins: Admin accounts and their features. Super Admin only. */
export const adminsRouter = Router();
adminsRouter.use(requireSuperAdmin);
adminsRouter.get('/', async (_req: Request, res: Response) => {
  sendData(res, { items: await listAdmins() });
});
adminsRouter.post('/', validate({ body: createAdminBody }), async (req: Request, res: Response) => {
  sendData(res, await createAdmin(authUser(req), req.body as CreateAdminInput), 201);
});
adminsRouter.patch(
  '/:id',
  validate({ params: userIdParams, body: updateAdminBody }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await updateAdmin(authUser(req), req.params.id, req.body as UpdateAdminInput));
  },
);
