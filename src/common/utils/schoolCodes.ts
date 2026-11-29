/**
 * The school's short form (Al-Mahdi Public High School). Admission numbers are stored as plain
 * numbers (1046) and shown as AMPH-1046; voucher numbers start with it too (AMPH-2612-1046).
 */
export const SCHOOL_CODE = 'AMPH';

export const formatAdmissionNo = (no: number): string => `${SCHOOL_CODE}-${no}`;

/** "AMPH-1046", "amph1046" or "1046" → "1046", so searches work with or without the code. */
export const stripSchoolCode = (text: string): string =>
  text.trim().replace(new RegExp(`^${SCHOOL_CODE}-?`, 'i'), '');
