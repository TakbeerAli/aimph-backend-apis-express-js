/**
 * The school's short forms. Admission numbers are stored as plain numbers (1046) given in
 * order by the server, and shown as APS&C-1046 (they were AMPH-1046 before). Voucher
 * numbers keep the old code (AMPH-2612-1046).
 */
export const SCHOOL_CODE = 'AMPH';
export const ADMISSION_PREFIX = 'APS&C';

export const formatAdmissionNo = (no: number): string => `${ADMISSION_PREFIX}-${no}`;

/** "APS&C-1046", "AMPH-1046", "amph1046" or "1046" → "1046", for searches. */
export const stripSchoolCode = (text: string): string =>
  text.trim().replace(/^(aps&c|amph)-?/i, '');
