import { stripSchoolCode } from '../../common/utils/schoolCodes.js';

export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Student search: every word must appear somewhere in name, father's name, admission no. or
 * phone. "APS&C-1046" or "AMPH-1046" also finds students whose search text has the other code.
 * Also used by the payments search.
 */
export function studentSearchConditions(q: string) {
  return (
    q
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 5)
      .map((w) => stripSchoolCode(w) || w)
      // Phones are kept as +923331112233: "0333-111" searches the digits.
      .map((w) => (/^\+?[\d-]+$/.test(w) && /\d/.test(w) ? w.replace(/\D/g, '') : w))
      .map((w) => ({ searchText: { $regex: escapeRegex(w) } }))
  );
}
