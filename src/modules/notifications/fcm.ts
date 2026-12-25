import { createSign } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../common/logger.js';
import { env } from '../../config/env.js';

/*
 * Firebase Cloud Messaging (HTTP v1). Needs one secret: the Firebase service account key, in
 * FIREBASE_SERVICE_ACCOUNT (the JSON itself, or base64 of it). Without it push is simply off.
 */

export type PushChannel = 'fees' | 'attendance' | 'school';

export interface PushPayload {
  title: string;
  body: string;
  /** Android notification channel: parents can turn each one off in the phone's settings. */
  channel: PushChannel;
  /** What to open when it is tapped. FCM allows only text values. */
  data: Record<string, string>;
}

/** GONE: the app was removed from that phone, so its token must be forgotten. */
export type PushOutcome = 'SENT' | 'GONE' | 'FAILED';
export type PushTransport = (token: string, payload: PushPayload) => Promise<PushOutcome>;

const accountSchema = z.object({
  project_id: z.string().min(1),
  client_email: z.string().min(1),
  private_key: z.string().includes('PRIVATE KEY'),
});
type ServiceAccount = z.infer<typeof accountSchema>;

const TIMEOUT_MS = 10_000;

/** A bad key must not stop the school's server from starting: push stays off and it is logged. */
export function readServiceAccount(raw: string | undefined): ServiceAccount | null {
  if (!raw?.trim()) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const account = accountSchema.parse(JSON.parse(text));
    // Some hosts store the line breaks of the key as "\n" text.
    return { ...account, private_key: account.private_key.replace(/\\n/g, '\n') };
  } catch {
    logger.error('FIREBASE_SERVICE_ACCOUNT is not a valid service account key; push is off');
    return null;
  }
}

export function fcmTransport(account: ServiceAccount): PushTransport {
  let cached: { token: string; expiresAt: number } | null = null;

  /** OAuth access token for the service account, reused until shortly before it ends. */
  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const now = Math.floor(Date.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(account.private_key, 'base64url');
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Google sign-in for push failed (${res.status})`);
    const body = z
      .object({ access_token: z.string(), expires_in: z.number() })
      .parse(await res.json());
    cached = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return cached.token;
  }

  return async (token, payload) => {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await accessToken()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: payload.title, body: payload.body },
            data: payload.data,
            android: { priority: 'HIGH', notification: { channel_id: payload.channel } },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (res.ok) return 'SENT';
    const answer = await res.text();
    if (/UNREGISTERED|SENDER_ID_MISMATCH/.test(answer)) return 'GONE';
    logger.warn({ status: res.status }, 'Push notification was not accepted');
    return 'FAILED';
  };
}

const account = readServiceAccount(env.FIREBASE_SERVICE_ACCOUNT);
let transport: PushTransport | null = account ? fcmTransport(account) : null;

export const pushTransport = (): PushTransport | null => transport;

/** Tests replace the sender (or turn push off with null). */
export function setPushTransport(next: PushTransport | null): void {
  transport = next;
}
