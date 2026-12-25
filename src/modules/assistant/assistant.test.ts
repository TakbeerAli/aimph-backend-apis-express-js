import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admit,
  bearer,
  createUser,
  login,
  resetDatabase,
  setupSchool,
  type Tokens,
} from '../../../test/helpers.js';
import { createApp } from '../../app.js';
import { newId } from '../../common/utils/ids.js';
import { env } from '../../config/env.js';
import { saveSheet } from '../attendance/attendance.service.js';
import type { StudentDoc } from '../students/students.model.js';
import { answerLanguage } from './assistant.service.js';
import { runTool } from './assistant.tools.js';

// "Today" is Thursday 26 Nov 2026 in Karachi. Only Date is faked.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-26T10:00:00+05:00'));
});
afterAll(() => {
  vi.useRealTimers();
});

const TODAY = '2026-11-26';
const settable = env as { GROQ_API_KEY?: string; GROQ_MODEL: string };

/** A fake Groq: answers each request with the next reply in the list. */
function fakeGroq(replies: (object | number)[]) {
  const bodies: { model: string; messages: { role: string; content: string }[] }[] = [];
  const fetchMock = vi.fn((_url: string, init: { body: string; headers: object }) => {
    bodies.push(JSON.parse(init.body) as (typeof bodies)[number]);
    const next = replies.shift();
    if (typeof next === 'number') return Promise.resolve(new Response('{}', { status: next }));
    return Promise.resolve(
      new Response(JSON.stringify({ choices: [{ message: next }] }), { status: 200 }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return { bodies, fetchMock };
}

const toolCall = (name: string, args: object) => ({
  content: null,
  tool_calls: [
    { id: `c-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
});

describe('data assistant', () => {
  let app: ReturnType<typeof createApp>;
  let school: Awaited<ReturnType<typeof setupSchool>>;
  let admin: Tokens;
  let teacher: Tokens;
  let ali: StudentDoc;
  let sara: StudentDoc;

  beforeEach(async () => {
    await resetDatabase();
    settable.GROQ_API_KEY = 'test-key';
    settable.GROQ_MODEL = 'openai/gpt-oss-120b';
    app = createApp();
    school = await setupSchool();
    admin = await login(app, school.admin);
    teacher = await login(app, await createUser({ assignedSectionIds: [school.s5A] }));
    const in5A = { classId: school.class5Id, sectionId: school.s5A };
    ali = await admit(school.actor, in5A, { rollNo: 1 });
    sara = await admit(school.actor, in5A, { fullName: 'Sara Khan', rollNo: 2 });
    await admit(school.actor, in5A, { fullName: 'Hamza Ali', rollNo: 3 });
    await admit(
      school.actor,
      { classId: school.class5Id, sectionId: school.s5B },
      { fullName: 'Bilal Ahmed' },
    );
    // 5-A marked today: Ali absent, Sara late, Hamza present. 5-B not marked.
    await saveSheet(school.actor, {
      id: newId(),
      sectionId: school.s5A,
      date: TODAY,
      entries: [
        { studentId: ali._id, status: 'ABSENT' },
        { studentId: sara._id, status: 'LATE' },
      ],
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ask = (question: string, tokens = admin) =>
    request(app)
      .post('/api/v1/assistant/chat')
      .set('Authorization', bearer(tokens))
      .send({ messages: [{ role: 'user', content: question }] });

  it("counts today's attendance the same way as the app (late counts as present)", async () => {
    const overview = (await runTool(school.actor, 'school_overview', {})) as {
      activeStudents: number;
      attendanceToday: Record<string, unknown>;
    };
    expect(overview.activeStudents).toBe(4);
    expect(overview.attendanceToday).toMatchObject({
      present: 2,
      absent: 1,
      late: 1,
      markedStudents: 3,
      sectionsMarked: '1 of 2',
    });

    const day = (await runTool(school.actor, 'attendance', { date: '', class: '5-A' })) as Record<
      string,
      unknown
    >;
    expect(day).toMatchObject({ date: TODAY, scope: 'Class 5-A', present: 2, absent: 1 });
    expect(day.notPresent).toEqual([{ name: 'Ali Raza', section: '5-A', status: 'ABSENT' }]);

    // Class names are matched loosely; unknown ones come back as an error for the model.
    expect(await runTool(school.actor, 'attendance', { class: 'class 5' })).toMatchObject({
      scope: 'Class 5',
      sectionsMarked: '1 of 2',
    });
    expect(await runTool(school.actor, 'attendance', { class: '5 b' })).toMatchObject({
      scope: 'Class 5-B',
      sectionsMarked: '0 of 1',
    });
    expect(await runTool(school.actor, 'attendance', { class: 'Class 9' })).toHaveProperty('error');
    expect(await runTool(school.actor, 'attendance', { date: '2026-12-01' })).toHaveProperty(
      'error',
    );
  });

  it('finds students without phone numbers or addresses', async () => {
    const found = (await runTool(school.actor, 'find_students', { query: 'sara' })) as {
      found: number;
      students: Record<string, unknown>[];
    };
    expect(found.found).toBe(1);
    expect(found.students[0]).toMatchObject({ name: 'Sara Khan', section: '5-A', rollNo: 2 });
    expect(JSON.stringify(found)).not.toMatch(/0345|House 1/);
    expect(await runTool(school.actor, 'find_students', { class: '5-A' })).toMatchObject({
      found: 3,
    });
  });

  it('answers through the tools and returns which tools it used', async () => {
    const groq = fakeGroq([
      toolCall('school_overview', {}),
      { content: '2 students are present today (1 absent). 1 of 2 sections marked.' },
    ]);
    const res = await ask('How many students are present today?');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      reply: '2 students are present today (1 absent). 1 of 2 sections marked.',
      tools: ['school_overview'],
    });
    // The model got today's date and the real numbers from the tool.
    const [first, second] = groq.bodies;
    expect(first!.messages[0]!.content).toContain(`Thursday ${TODAY}`);
    const toolMessage = second!.messages.find((m) => m.role === 'tool')!;
    expect(JSON.parse(toolMessage.content).attendanceToday.present).toBe(2);
    expect(groq.fetchMock.mock.calls[0]![1].headers).toMatchObject({
      authorization: 'Bearer test-key',
    });
  });

  it('falls back to the smaller model on the free-plan limit, then says it is busy', async () => {
    const groq = fakeGroq([429, { content: 'Hello!' }]);
    expect((await ask('hi')).body.data.reply).toBe('Hello!');
    expect(groq.bodies.map((b) => b.model)).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);

    fakeGroq([429, 429]);
    const busy = await ask('hi');
    expect(busy.status).toBe(503);
    expect(busy.body.error.message).toMatch(/free plan limit/);
  });

  it('answers in the language of the question', () => {
    for (const q of [
      'When is the next holiday?',
      'How much did each person collect this month?',
      'Tell me about Sara Khan',
      'Ali Raza',
      '1046',
    ]) {
      expect(answerLanguage(q), q).toBe('English');
    }
    for (const q of [
      'Aaj kitne bachay hazir hain?',
      'Is mahine kin bachon ne fees nahi di?',
      'agli chutti kab hai',
    ]) {
      expect(answerLanguage(q), q).toMatch(/^Roman Urdu/);
    }
    expect(answerLanguage('آج کتنے طلبہ حاضر ہیں؟')).toMatch(/Urdu script/);
  });

  it('is for the Admin only, and off without a key', async () => {
    fakeGroq([]);
    expect((await ask('hi', teacher)).status).toBe(403);
    settable.GROQ_API_KEY = undefined;
    const off = await ask('hi');
    expect(off.status).toBe(503);
    expect(off.body.error.message).toBe('The assistant is not set up yet.');
  });
});
