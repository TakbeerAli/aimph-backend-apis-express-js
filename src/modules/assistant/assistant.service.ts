import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { todayString } from '../../common/utils/dates.js';
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { getSettings } from '../settings/settings.service.js';
import { runTool, TOOL_SPECS } from './assistant.tools.js';
import type { ChatInput } from './assistant.schemas.js';

/*
 * Data assistant (Admin): a Groq chat model answers questions about the school by calling
 * the read-only tools in assistant.tools.ts. The model never sees the database directly and
 * is told to answer only from tool results.
 *
 * Built for free Groq keys (low token limits): only the last few messages are sent, tool
 * results are small, reasoning is kept low, and a rate-limited big model falls back once to
 * the smaller one.
 */

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const FALLBACK_MODEL = 'openai/gpt-oss-20b';
const MAX_TOOL_ROUNDS = 3;
const HISTORY = 6;

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface Completion {
  choices: { message: { content: string | null; tool_calls?: ToolCall[] } }[];
}

export interface ChatReply {
  reply: string;
  /** Tools the answer used (shown as "Based on: …" in the app). */
  tools: string[];
}

function systemPrompt(schoolName: string): string {
  const today = todayString();
  const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  });
  return [
    `You are the data assistant of ${schoolName}'s school management app.`,
    `Today is ${weekday} ${today} (Pakistan time).`,
    'Rules:',
    '- Use the tools for every question about school data. Answer only from tool results; never guess or invent numbers, names or dates.',
    '- If no tool can answer, say so in one line.',
    '- "Present" includes students marked late. If attendance is not marked yet for some sections, say so.',
    '- Money is Pakistani rupees, written like "Rs 12,500".',
    '- Be short: the direct answer first, then a few key details. Use a short list for several items.',
    '- Plain text only: you may use **bold** and lines starting with "- "; no tables or headings.',
    '- Reply in the language of the question (English, Urdu or Roman Urdu).',
  ].join('\n');
}

async function complete(model: string, messages: Message[]): Promise<Completion> {
  const key = env.GROQ_API_KEY;
  if (!key) throw new AppError('SERVICE_UNAVAILABLE', 'The assistant is not set up yet.');
  let res: Response;
  try {
    res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        tools: TOOL_SPECS.map((t) => ({ type: 'function', function: t })),
        tool_choice: 'auto',
        temperature: 0.1,
        max_completion_tokens: 900,
        ...(model.startsWith('openai/gpt-oss') && { reasoning_effort: 'low' }),
      }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (error) {
    logger.warn({ err: error }, 'Groq request failed');
    throw new AppError('SERVICE_UNAVAILABLE', 'Could not reach the assistant. Try again.');
  }
  if (res.status === 429) {
    throw new AppError('SERVICE_UNAVAILABLE', 'RATE_LIMITED');
  }
  if (!res.ok) {
    logger.warn({ status: res.status, body: (await res.text()).slice(0, 300) }, 'Groq error');
    throw new AppError('SERVICE_UNAVAILABLE', 'The assistant could not answer. Try again.');
  }
  return (await res.json()) as Completion;
}

/** The big model first; on its free-tier limit, the smaller model once. */
async function completeWithFallback(messages: Message[]): Promise<Completion> {
  try {
    return await complete(env.GROQ_MODEL, messages);
  } catch (error) {
    const limited = error instanceof AppError && error.message === 'RATE_LIMITED';
    if (!limited || env.GROQ_MODEL === FALLBACK_MODEL) throw busy(error);
    try {
      return await complete(FALLBACK_MODEL, messages);
    } catch (again) {
      throw busy(again);
    }
  }
}

const busy = (error: unknown) =>
  error instanceof AppError && error.message === 'RATE_LIMITED'
    ? new AppError(
        'SERVICE_UNAVAILABLE',
        'The assistant is busy (free plan limit). Please try again in a minute.',
      )
    : error;

const parseArgs = (raw: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(raw || '{}');
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export async function chat(user: AuthUser, input: ChatInput): Promise<ChatReply> {
  const settings = await getSettings();
  const messages: Message[] = [
    { role: 'system', content: systemPrompt(settings.schoolName || 'the school') },
    ...input.messages.slice(-HISTORY).map((m) => ({ role: m.role, content: m.content })),
  ];
  const used: string[] = [];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const message = (await completeWithFallback(messages)).choices[0]?.message;
    if (!message) break;
    const calls = message.tool_calls ?? [];
    if (calls.length === 0 || round === MAX_TOOL_ROUNDS) {
      const reply = (message.content ?? '').trim();
      if (reply) return { reply, tools: used };
      break;
    }
    messages.push({ role: 'assistant', content: message.content ?? '', tool_calls: calls });
    for (const call of calls) {
      let result: unknown;
      try {
        result = await runTool(user, call.function.name, parseArgs(call.function.arguments));
      } catch (error) {
        result = { error: error instanceof Error ? error.message : 'Tool failed' };
      }
      if (!used.includes(call.function.name)) used.push(call.function.name);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { reply: 'Sorry, I could not find an answer. Please ask in another way.', tools: used };
}
