# CLAUDE.md — Al-Mahdi backend

Notes for working on this codebase. README.md has the full feature descriptions.

## Commands

- `npx tsc --noEmit` · `npx eslint src test scripts --quiet` · `npx vitest run` · `npx prettier --write <files>`
- Tests need a MongoDB replica set (transactions). Locally: `mongod --replSet rs0 --port 27018` with
  `MONGODB_URI=mongodb://localhost:27018/...?directConnection=true` (no Docker on the dev machine).

## Conventions

- ESM with `.js` import extensions; Mongoose 9 (`QueryFilter`), Zod 4, Express 5.
- Business logic lives in `*.service.ts`; routes stay thin (`validate`, `requireRole` / `requirePermission`,
  `sendData`).
- Writes that touch more than one document go through `withTransaction(fn)` and `writeAudit(session, …)`.
- Synced collections use `syncPlugin` (`version` + `syncSeq`); `save()` checks the version. Bulk inserts use
  `insertManySynced`. New synced collections must be added to `sync.service.ts` (pull list, teacher scoping).
- Errors: `throw new AppError(code, message, details)`; codes and HTTP status are in `common/errors.ts`.
- Every new endpoint goes into `src/docs/openapi.ts` (the docs test counts them and calls each path).
- Do not change fee, attendance or certificate logic when working on another module.

## Tests module (daily / weekly / monthly class tests)

Files: `src/modules/tests/`: `tests.engine.ts`, `tests.models.ts`, `tests.schemas.ts`, `tests.service.ts`,
`tests.routes.ts` and tests. Separate from the Result module: no grades, positions or pass/fail, never added to
exam results.

- `tests.engine.ts` is pure (no imports) and copied byte for byte to `AlMahdiApp/src/schoolTests/engine.ts`
  (same steps as the result engine; the app's `.prettierignore` skips it; `tests.engine.test.ts` fails if the copies differ).
- Life cycle: `IN_PROGRESS -> SUBMITTED`; Admin can reopen or correct a mark (reason, audited) and soft-delete (reason).
- A teacher sees only their own tests (`TEST_NOT_FOUND` for others). Teachers pull `test_roster` (every active
  student, few fields) so they can test any class, not only their own sections.
- Marks: whole or .5 up to the total; empty = not entered (never zero); low = below 40%, shown in red only.
- Sync ops: `SAVE_TEST`, `SAVE_TEST_MARK`, `SUBMIT_TEST`, `DELETE_TEST`. The app holds a test's later ops while
  its `SAVE_TEST` is refused.

## Result module

Files: `src/modules/results/` — `results.engine.ts`, `results.models.ts`, `results.schemas.ts`,
`results.service.ts`, `results.routes.ts`, tests and `results.fixtures.json`.

### The shared engine

`results.engine.ts` is **pure TypeScript with no imports** and is copied byte for byte to the app
(`AlMahdiApp/src/results/engine.ts`). The backend file is the master copy:

1. Edit the backend file, run `npx prettier --write` on it.
2. `cp src/modules/results/results.engine.ts ../AlMahdiApp/src/results/engine.ts`
   (and the fixtures file if it changed). The app's `.prettierignore` skips both files so they stay identical.
3. `results.engine.test.ts` fails if the two copies differ or give different output.

It holds every rule: grade bands, pass/fail/absent, half-up rounding to 2 decimals (integer tenths inside, no
floating-point drift), competition ranking, and the six report builders. Never compute a result anywhere else.

`results.fixtures.json` is the worked example (Class 5-A/5-B) used by both test suites. Regenerate its
`expected` part only after checking the numbers by hand against tests 1–8.

### Exam life cycle

`DRAFT → MARKS_OPEN → LOCKED → PUBLISHED`

- **open**: writes `subjectsSnapshot`, `gradeScaleSnapshot`, `ruleSnapshot`. From then on the exam ignores
  settings and class-subject changes.
- **marks/notes**: only while `MARKS_OPEN`; idempotent by (exam, student, subject); `VERSION_CONFLICT` carries the
  server copy in `details.current`. Teachers: own sections only.
- **lock** / **reopen** (reason, audited).
- **publish**: completeness check (`RESULT_INCOMPLETE` + `details.missing`), then one transaction writes
  `exam_results` and `headerSnapshot`. Reports on a published exam read `exam_results`, never the marks.
- **correct-mark** after publishing: recompute the class from the frozen student data, `revision + 1` for that
  student, positions updated for the rest, audit entry with the reason.

Students of an exam = enrolled in its classes on the exam **end date** (`enrolledStudents(sectionId, date)`), in
the section they were in on that date.
