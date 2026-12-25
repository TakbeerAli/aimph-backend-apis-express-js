import { Router, type Request, type Response } from 'express';
import { requireFeature, requirePermission } from '../../common/permissions.js';
import { z } from 'zod';
import { authUser } from '../../common/middleware/auth.js';
import { singleImage } from '../../common/middleware/upload.js';
import { sendData } from '../../common/respond.js';
import {
  parentAccountStatus,
  portalPassword,
  setUpParentAccount,
} from '../parents/parents.service.js';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteParentLogin, deleteStudent } from '../deletions/deletions.service.js';
import { setStudentPhoto } from './students.photo.js';
import { studentRecordFor } from './students.record.js';
import { validate } from '../../common/middleware/validate.js';
import * as controller from './students.controller.js';
import {
  admitStudentBody,
  changeSectionBody,
  importStudentsBody,
  listStudentsQuery,
  promoteBody,
  rejoinBody,
  studentIdParams,
  updateStudentBody,
  withdrawBody,
} from './students.schemas.js';

// Mounted behind requireAuth in app.ts. Staff can view; only an Admin with the feature changes students.
export const studentsRouter = Router();
const admin = requireFeature('STUDENTS');
const portal = requireFeature('PARENT_LOGINS');

studentsRouter.get('/', validate({ query: listStudentsQuery }), controller.list);
// Admission permission: admit students and edit their details (photo too).
const admission = requirePermission('ADMISSION');
studentsRouter.post('/', admission, validate({ body: admitStudentBody }), controller.admit);
studentsRouter.post(
  '/import',
  admin,
  validate({ body: importStudentsBody }),
  controller.importMany,
);
studentsRouter.post('/promote', admin, validate({ body: promoteBody }), controller.promote);
studentsRouter.get('/:id', validate({ params: studentIdParams }), controller.get);
/** School Records: the full record of one student (also after they left). Admin only. */
studentsRouter.get(
  '/:id/record',
  admin,
  validate({ params: studentIdParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await studentRecordFor(authUser(req), req.params.id));
  },
);
studentsRouter.get(
  '/:id/fee-history',
  validate({ params: studentIdParams }),
  controller.feeHistory,
);
studentsRouter.patch(
  '/:id',
  admission,
  validate({ params: studentIdParams, body: updateStudentBody }),
  controller.update,
);
studentsRouter.delete('/:id', ...superAdminDelete(deleteStudent));
studentsRouter.post(
  '/:id/change-section',
  admin,
  validate({ params: studentIdParams, body: changeSectionBody }),
  controller.changeSection,
);
studentsRouter.post(
  '/:id/withdraw',
  admin,
  validate({ params: studentIdParams, body: withdrawBody }),
  controller.withdraw,
);
/** Left or graduated → active again, with corrected details and a class. */
studentsRouter.post(
  '/:id/rejoin',
  admin,
  validate({ params: studentIdParams, body: rejoinBody }),
  controller.rejoin,
);

const parentAccountBody = z.object({ reset: z.boolean().optional() });

/** The family login this student is on (Admin). */
studentsRouter.get(
  '/:id/parent-account',
  portal,
  validate({ params: studentIdParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await parentAccountStatus(req.params.id));
  },
);

studentsRouter.delete('/:id/parent-account', ...superAdminDelete(deleteParentLogin));

/** Creates or links the family login; with reset: true it gets a new password. */
studentsRouter.post(
  '/:id/parent-account',
  portal,
  validate({ params: studentIdParams, body: parentAccountBody }),
  async (req: Request<{ id: string }>, res: Response) => {
    const { reset } = req.body as z.infer<typeof parentAccountBody>;
    sendData(res, await setUpParentAccount(authUser(req), req.params.id, { reset }));
  },
);

/** Shows the portal password the school gave. POST: every look is written to the audit log. */
studentsRouter.post(
  '/:id/parent-account/show-password',
  portal,
  validate({ params: studentIdParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await portalPassword(authUser(req), req.params.id));
  },
);

/** Multipart field "file": PNG or JPG under 2 MB. */
studentsRouter.post(
  '/:id/photo',
  admission,
  validate({ params: studentIdParams }),
  singleImage,
  async (req: Request<{ id: string }>, res: Response) => {
    // singleImage guarantees the file is present.
    sendData(res, await setStudentPhoto(authUser(req), req.params.id, req.file!.buffer));
  },
);
