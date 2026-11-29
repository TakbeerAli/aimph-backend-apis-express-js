import { parsePhoneNumberFromString, type PhoneNumber } from 'libphonenumber-js/max';
import { z } from 'zod';

/** Numbers typed without a country code (0345-1112233) are read as Pakistani. */
export const DEFAULT_COUNTRY = 'PK' as const;

/** A valid mobile/landline number in any country, or null. */
export function parsePhone(raw: string): PhoneNumber | null {
  const parsed = parsePhoneNumberFromString(raw.trim(), DEFAULT_COUNTRY);
  return parsed?.isValid() ? parsed : null;
}

/** "+923451112233" → "923451112233": the username of a parent login. */
export const phoneDigits = (e164: string): string => e164.replace(/\D/g, '');

/**
 * Digits a person might type to find this number: international (923451112233) and
 * national (03451112233). Old numbers that do not parse just give their own digits.
 */
export function phoneSearchDigits(raw: string): string[] {
  const parsed = parsePhone(raw);
  if (!parsed) return [raw.replace(/\D/g, '')];
  return [phoneDigits(parsed.number), parsed.formatNational().replace(/\D/g, '')];
}

const PHONE_MESSAGE = 'Enter a valid phone number, e.g. 0345-1112233 or +971 50 123 4567.';

/** Any country's valid number, stored as E.164 (+923451112233). */
export const phoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(30)
  .transform((value, ctx) => {
    const parsed = parsePhone(value);
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: PHONE_MESSAGE });
      return z.NEVER;
    }
    return parsed.number;
  });
