import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

/*
 * Encrypts a short text that must be readable again (the portal password the school gave to a
 * family), so that a copy of the database alone does not show it. AES-256-GCM; the key comes
 * from the server's JWT_REFRESH_SECRET. If that secret changes, old texts can no longer be
 * read and the Admin simply makes a new password.
 */

const key = Buffer.from(
  hkdfSync('sha256', env.JWT_REFRESH_SECRET, 'almahdi', 'portal-password-v1', 32),
);

export function seal(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/** null when it cannot be read (changed secret or damaged value). */
export function unseal(sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
