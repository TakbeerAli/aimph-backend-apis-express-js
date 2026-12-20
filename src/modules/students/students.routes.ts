import { Router, type Request, type Response } from 'express';
import { requirePermission } from '../../common/permissions.js';
import { z } from 'zod';
import { authUser, requireRole } from '../../common/middleware/auth.js';
import { singleImage } from '../../common/middleware/upload.js';
import { sendData } from '../../common/respond.js';
import { parentAccountStatus, setUpParentAccount } from '../parents/parents.service.js';
import { setStudentPhoto } from './students.photo.js';
import { studentRecord } from './students.record.js';
import { validate } from '../../common/middleware/validate.js';
import * as controller from './students.controller.js';
import {
  admitStudentBody,
  changeSectionBody,
  importStudentsBody,
  listStudentsQuery,
  promoteBody,
  studentIdParams,
  updateStudentBody,
  withdrawBody,
} from './students.schemas.js';

// Mounted behind requireAuth in app.ts. Staff can view; only Admin changes students.
export const studentsRouter = Router();
const admin = requireRole('ADMIN');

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
    sendData(res, await studentRecord(req.params.id));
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

const parentAccountBody = z.object({ reset: z.boolean().optional() });

/** The family login this student is on (Admin). */
studentsRouter.get(
  '/:id/parent-account',
  admin,
  validate({ params: studentIdParams }),
  async (req: Request<{ id: string }>, res: Response) => {
    sendData(res, await parentAccountStatus(req.params.id));
  },
);

/** Creates or links the family login; with reset: true it gets a new password. */
studentsRouter.post(
  '/:id/parent-account',
  admin,
  validate({ params: studentIdParams, body: parentAccountBody }),
  async (req: Request<{ id: string }>, res: Response) => {
    const { reset } = req.body as z.infer<typeof parentAccountBody>;
    sendData(res, await setUpParentAccount(authUser(req), req.params.id, { reset }));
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
