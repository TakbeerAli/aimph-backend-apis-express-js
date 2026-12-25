import { Router } from 'express';
import { requireFeature } from '../../common/permissions.js';
import { validate } from '../../common/middleware/validate.js';
import { calendarSettingsRouter } from '../calendar/calendar.routes.js';
import { certificateSettingsRouter } from './certificate-settings.js';
import * as controller from './settings.controller.js';
import { putLogoBody, updateSettingsBody } from './settings.schemas.js';

// Mounted behind requireAuth in app.ts.
export const settingsRouter = Router();

settingsRouter.get('/', controller.get);
settingsRouter.patch(
  '/',
  requireFeature('SETTINGS'),
  validate({ body: updateSettingsBody }),
  controller.update,
);
// The logo is kept apart from the settings document so phones only download it when needed.
settingsRouter.get('/logo', controller.getLogo);
settingsRouter.put(
  '/logo',
  requireFeature('SETTINGS'),
  validate({ body: putLogoBody }),
  controller.putLogo,
);
settingsRouter.delete('/logo', requireFeature('SETTINGS'), controller.deleteLogo);

// Certificate signer, signature and stamp (Admin only).
settingsRouter.use('/certificate', certificateSettingsRouter);
// Weekly off days (everyone reads; Admin changes).
settingsRouter.use('/calendar', calendarSettingsRouter);
