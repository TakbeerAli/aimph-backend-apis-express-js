import type { z } from 'zod';

/** "guardian.fatherCnic" → "Father cnic"; "dateOfBirth" → "Date of birth". */
export function fieldLabel(path: string): string {
  const last =
    path
      .split('.')
      .filter((p) => !/^\d+$/.test(p))
      .pop() ?? path;
  const words = last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Validation problems by field, e.g. { "guardian.phone": "Enter a valid phone number…" },
 * so the app can mark each wrong field in red. Keeps the first problem of each field.
 */
export function issuesByField(error: z.ZodError, prefix = ''): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = [prefix, ...issue.path.map(String)].filter(Boolean).join('.') || '_';
    fields[path] ??= issue.message;
  }
  return fields;
}

/** "Phone: Enter a valid phone number … (and 2 more)" instead of "Some fields are invalid." */
export function fieldErrorsMessage(fields: Record<string, string>): string {
  const entries = Object.entries(fields);
  if (entries.length === 0) return 'Some fields are invalid.';
  const [[path, message]] = entries as [[string, string]];
  const first = path === '_' ? message : `${fieldLabel(path)}: ${message}`;
  return entries.length > 1 ? `${first} (and ${entries.length - 1} more)` : first;
}
