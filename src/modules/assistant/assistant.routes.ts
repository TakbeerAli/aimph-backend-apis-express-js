import { Router, type Request, type Response } from 'express';
import { authUser, requireRole } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import { chatBody, type ChatInput } from './assistant.schemas.js';
import { chat } from './assistant.service.js';

/** /assistant: ask questions about the school's data (Admin only). */
export const assistantRouter = Router();
assistantRouter.use(requireRole('ADMIN'));

assistantRouter.post('/chat', validate({ body: chatBody }), async (req: Request, res: Response) => {
  sendData(res, await chat(authUser(req), req.body as ChatInput));
});
