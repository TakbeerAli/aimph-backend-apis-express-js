import { Router, type Request, type Response } from 'express';
import { authUser, requireRole } from '../../common/middleware/auth.js';
import { validate } from '../../common/middleware/validate.js';
import { sendData } from '../../common/respond.js';
import {
  classReportQuery,
  correctMarkBody,
  createTestBody,
  deleteBody,
  idParams,
  listTestsQuery,
  putMarksBody,
  reasonBody,
  studentParams,
  submitBody,
  testFilters,
  updateTestBody,
  type CorrectTestMarkInput,
  type CreateTestInput,
  type ListTestsQuery,
  type TestFiltersInput,
  type TestMarkItem,
  type UpdateTestInput,
} from './tests.schemas.js';
import * as service from './tests.service.js';

/*
 * /tests (mounted behind requireAuth for Admin and Teacher in app.ts). Teachers reach only their
 * own tests (checked in the service); reports, reopen and correct are Admin only.
 */

type IdReq = Request<{ id: string }>;
const admin = requireRole('ADMIN');
const filters = (req: Request) => req.query as unknown as TestFiltersInput;

export const testsRouter = Router();

testsRouter.get('/', validate({ query: listTestsQuery }), async (req: Request, res: Response) => {
  sendData(res, await service.listTests(authUser(req), req.query as unknown as ListTestsQuery));
});
testsRouter.post('/', validate({ body: createTestBody }), async (req: Request, res: Response) => {
  const { test, duplicate } = await service.createTest(authUser(req), req.body as CreateTestInput);
  sendData(res, test, duplicate ? 200 : 201);
});
testsRouter.get('/subjects', async (_req: Request, res: Response) => {
  sendData(res, await service.listSubjects());
});

testsRouter.get(
  '/reports/overview',
  admin,
  validate({ query: testFilters }),
  async (req: Request, res: Response) => {
    sendData(res, await service.overviewReport(authUser(req), filters(req)));
  },
);
testsRouter.get(
  '/reports/class',
  admin,
  validate({ query: classReportQuery }),
  async (req: Request, res: Response) => {
    sendData(
      res,
      await service.classTestReport(
        authUser(req),
        filters(req) as TestFiltersInput & { classId: string },
      ),
    );
  },
);
testsRouter.get(
  '/reports/student/:studentId',
  admin,
  validate({ params: studentParams, query: testFilters }),
  async (req: Request<{ studentId: string }>, res: Response) => {
    sendData(
      res,
      await service.studentTestReport(authUser(req), req.params.studentId, filters(req)),
    );
  },
);
testsRouter.get(
  '/reports/teachers',
  admin,
  validate({ query: testFilters }),
  async (req: Request, res: Response) => {
    sendData(res, await service.teacherTestReport(authUser(req), filters(req)));
  },
);

testsRouter.get('/:id', validate({ params: idParams }), async (req: IdReq, res: Response) => {
  sendData(res, await service.getTest(authUser(req), req.params.id));
});
testsRouter.patch(
  '/:id',
  validate({ params: idParams, body: updateTestBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.updateTest(authUser(req), req.params.id, req.body as UpdateTestInput),
    );
  },
);
testsRouter.delete(
  '/:id',
  validate({ params: idParams, body: deleteBody }),
  async (req: IdReq, res: Response) => {
    const { reason } = (req.body ?? {}) as { reason?: string };
    sendData(res, await service.deleteTest(authUser(req), req.params.id, reason));
  },
);
testsRouter.put(
  '/:id/marks',
  validate({ params: idParams, body: putMarksBody }),
  async (req: IdReq, res: Response) => {
    sendData(res, await service.putMarks(authUser(req), req.params.id, req.body as TestMarkItem[]));
  },
);
testsRouter.post(
  '/:id/submit',
  validate({ params: idParams, body: submitBody }),
  async (req: IdReq, res: Response) => {
    const { markAbsent } = req.body as { markAbsent: boolean };
    const { test } = await service.submitTest(authUser(req), req.params.id, markAbsent);
    sendData(res, test);
  },
);
testsRouter.post(
  '/:id/reopen',
  admin,
  validate({ params: idParams, body: reasonBody }),
  async (req: IdReq, res: Response) => {
    const { reason } = req.body as { reason: string };
    sendData(res, await service.reopenTest(authUser(req), req.params.id, reason));
  },
);
testsRouter.post(
  '/:id/correct-mark',
  admin,
  validate({ params: idParams, body: correctMarkBody }),
  async (req: IdReq, res: Response) => {
    sendData(
      res,
      await service.correctMark(authUser(req), req.params.id, req.body as CorrectTestMarkInput),
    );
  },
);
