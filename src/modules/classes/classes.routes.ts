import { Router } from 'express';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteClass } from '../deletions/deletions.service.js';
import { requireFeature } from '../../common/permissions.js';
import { validate } from '../../common/middleware/validate.js';
import * as controller from './classes.controller.js';
import {
  addSectionBody,
  classIdParams,
  createClassBody,
  sectionParams,
  updateClassBody,
  updateSectionBody,
} from './classes.schemas.js';

// Mounted behind requireAuth in app.ts. Classes are deleted by the Super Admin only, sections
// by an Admin; one that old records name is kept for them but leaves every list.
export const classesRouter = Router();
const admin = requireFeature('SETTINGS');

classesRouter.get('/', controller.list);
classesRouter.post('/', admin, validate({ body: createClassBody }), controller.create);
classesRouter.patch(
  '/:id',
  admin,
  validate({ params: classIdParams, body: updateClassBody }),
  controller.update,
);
classesRouter.delete('/:id', ...superAdminDelete(deleteClass));
classesRouter.post(
  '/:id/sections',
  admin,
  validate({ params: classIdParams, body: addSectionBody }),
  controller.addSection,
);
classesRouter.patch(
  '/:id/sections/:sectionId',
  admin,
  validate({ params: sectionParams, body: updateSectionBody }),
  controller.updateSection,
);
classesRouter.delete(
  '/:id/sections/:sectionId',
  admin,
  validate({ params: sectionParams }),
  controller.deleteSection,
);
