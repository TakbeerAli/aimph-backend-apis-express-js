import { Router, type Request, type Response } from 'express';
import { authUser, requireRole } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import type { ReportType } from './results.engine.js';
import {
  classSubjectsParams,
  classSubjectsQuery,
  copyClassSubjectsBody,
  correctMarkBody,
  createExamBody,
  createSubjectBody,
  examStudentParams,
  examsQuery,
  idParams,
  marksQuery,
  putClassSubjectsBody,
  putMarksBody,
  putNotesBody,
  reasonBody,
  reportParams,
  reportQuery,
  resultSettingsBody,
  resultsQuery,
  updateExamBody,
  updateSubjectBody,
  type ClassSubjectsQuery,
  type CopyClassSubjectsInput,
  type CorrectMarkInput,
  type CreateExamInput,
  type CreateSubjectInput,
  type MarkItem,
  type MarksQuery,
  type NoteItem,
  type PutClassSubjectsInput,
  type ReportQuery,
  type ResultSettingsInput,
  type ResultsQuery,
  type UpdateExamInput,
  type UpdateSubjectInput,
} from './results.schemas.js';
import { superAdminDelete } from '../deletions/deletions.routes.js';
import { deleteSubject } from '../deletions/deletions.service.js';
import * as service from './results.service.js';

/*
 * Result module routes (mounted behind requireAuth for Admin and Teacher in app.ts).
 * Admin: everything. Teacher: reads, and marks/notes/results of their own sections only
 * (checked in the service).
 */

type IdReq = Request<{ id: string }>;
const admin = requireRole('ADMIN');

/* /result-settings */
export const resultSettingsRouter = Router();
resultSettingsRouter.get('/', async (_req, res: Response) => {
  sendData(res, await service.getResultSettings());
});
resultSettingsRouter.put(
  '/',
  admin,
  validate({ body: resultSettingsBody }),
  async (req: Request, res: Response) => {
    sendData(
      res,
      await service.updateResultSettings(authUser(req), req.body as ResultSettingsInput),
    );
  },
);

/* /subjects */
export const subjectsRouter = Router();
subjectsRouter.get('/', async (_req, res: Response) => {
  sendData(res, await service.listSubjects());
});
subjectsRouter.post(
  '/',
  admin,
  validate({ body: createSubjectBody }),
  async (req: Request, res: Response) => {
    sendData(res, await service.createSubject(authUser(req), req.body as CreateSubjectInput), 201);
  },
);
subjectsRouter.patch(
  '/:id',
  admin,
  validate({ params: idParams, body: updateSubjectBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.updateSubject(authUser(req), req.params.id, req.body as UpdateSubjectInput),
    );
  },
);

subjectsRouter.delete('/:id', ...superAdminDelete(deleteSubject));

/* /class-subjects */
export const classSubjectsRouter = Router();
classSubjectsRouter.get(
  '/',
  validate({ query: classSubjectsQuery }),
  async (req: Request, res: Response) => {
    const q = req.query as unknown as ClassSubjectsQuery;
    sendData(res, await service.listClassSubjects(q.sessionId, q.classId));
  },
);
classSubjectsRouter.put(
  '/:sessionId/:classId',
  admin,
  validate({ params: classSubjectsParams, body: putClassSubjectsBody }),
  async (req: Request<{ sessionId: string; classId: string }>, res: Response) => {
    sendData(
      res,
      await service.putClassSubjects(
        authUser(req),
        req.params.sessionId,
        req.params.classId,
        req.body as PutClassSubjectsInput,
      ),
    );
  },
);
classSubjectsRouter.post(
  '/copy',
  admin,
  validate({ body: copyClassSubjectsBody }),
  async (req: Request, res: Response) => {
    sendData(
      res,
      await service.copyClassSubjects(authUser(req), req.body as CopyClassSubjectsInput),
    );
  },
);

/* /exams */
export const examsRouter = Router();
examsRouter.get('/', validate({ query: examsQuery }), async (req: Request, res: Response) => {
  sendData(res, await service.listExams((req.query as { sessionId?: string }).sessionId));
});
examsRouter.post(
  '/',
  admin,
  validate({ body: createExamBody }),
  async (req: Request, res: Response) => {
    sendData(res, await service.createExam(authUser(req), req.body as CreateExamInput), 201);
  },
);
examsRouter.patch(
  '/:id',
  admin,
  validate({ params: idParams, body: updateExamBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.updateExam(authUser(req), req.params.id, req.body as UpdateExamInput),
    );
  },
);
examsRouter.delete(
  '/:id',
  admin,
  validate({ params: idParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await service.deleteExam(authUser(req), req.params.id));
  },
);
for (const [path, action] of [
  ['open', service.openExam],
  ['lock', service.lockExam],
  ['publish', service.publishExam],
] as const) {
  examsRouter.post(
    `/:id/${path}`,
    admin,
    validate({ params: idParams }),
    async (req: IdReq, res: Response) => {
      sendData(res, await action(authUser(req), req.params.id));
    },
  );
}
examsRouter.post(
  '/:id/reopen',
  admin,
  validate({ params: idParams, body: reasonBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.reopenExam(
        authUser(req),
        req.params.id,
        (req.body as { reason: string }).reason,
      ),
    );
  },
);

examsRouter.get(
  '/:id/marks',
  validate({ params: idParams, query: marksQuery }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.listMarks(authUser(req), req.params.id, req.query as unknown as MarksQuery),
    );
  },
);
examsRouter.put(
  '/:id/marks',
  validate({ params: idParams, body: putMarksBody }),
  async (req: IdReq, res: Response) => {
    sendData(res, await service.saveMarks(authUser(req), req.params.id, req.body as MarkItem[]));
  },
);
examsRouter.put(
  '/:id/notes',
  validate({ params: idParams, body: putNotesBody }),
  async (req: IdReq, res: Response) => {
    sendData(res, await service.saveNotes(authUser(req), req.params.id, req.body as NoteItem[]));
  },
);
examsRouter.get(
  '/:id/progress',
  validate({ params: idParams }),
  async (req: IdReq, res: Response) => {
    sendData(res, await service.examProgress(authUser(req), req.params.id));
  },
);

examsRouter.get(
  '/:id/results',
  validate({ params: idParams, query: resultsQuery }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.examResults(authUser(req), req.params.id, req.query as ResultsQuery),
    );
  },
);
examsRouter.get(
  '/:id/results/:studentId',
  validate({ params: examStudentParams }),
  async (req: Request<{ id: string; studentId: string }>, res: Response) => {
    sendData(res, await service.studentResult(authUser(req), req.params.id, req.params.studentId));
  },
);
examsRouter.post(
  '/:id/results/:studentId/correct-mark',
  admin,
  validate({ params: examStudentParams, body: correctMarkBody }),
  async (req: Request<{ id: string; studentId: string }>, res: Response) => {
    sendData(
      res,
      await service.correctMark(
        authUser(req),
        req.params.id,
        req.params.studentId,
        req.body as CorrectMarkInput,
      ),
    );
  },
);
examsRouter.get(
  '/:id/reports/:type',
  validate({ params: reportParams, query: reportQuery }),
  async (req: Request<{ id: string; type: string }>, res: Response) => {
    sendData(
      res,
      await service.examReport(
        authUser(req),
        req.params.id,
        req.params.type as ReportType,
        req.query as unknown as ReportQuery,
      ),
    );
  },
);
