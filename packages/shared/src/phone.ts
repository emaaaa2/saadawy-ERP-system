/**
 * Egyptian phone normalisation, used to de-duplicate customers (R17).
 * Accepts: 01012345678, +201012345678, 00201012345678, 201012345678, Arabic-Indic digits, spaces/dashes.
 * Mobile numbers are stored as 20 + 10 digits (e.g. 201012345678). Landlines are kept as 20 + national digits.
 */
const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_ARABIC = '۰۱۲۳۴۵۶۷۸۹';

export function toAsciiDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹]/g, (ch) => {
    const i = ARABIC_INDIC.indexOf(ch);
    return String(i >= 0 ? i : EASTERN_ARABIC.indexOf(ch));
  });
}

export function normalizeEgyptPhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let digits = toAsciiDigits(input).replace(/\D/g, '');
  if (digits.startsWith('0020')) digits = digits.slice(4);
  else if (digits.startsWith('20') && digits.length >= 11) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = digits.slice(1);
  // Mobile: 1[0125] + 8 digits
  if (/^1[0125]\d{8}$/.test(digits)) return `20${digits}`;
  // Landline: area code + number, 8–9 national digits
  if (/^[2-9]\d{7,8}$/.test(digits)) return `20${digits}`;
  return null;
}

/** Display form: 01012345678 */
export function formatEgyptPhone(normalized: string): string {
  return normalized.startsWith('20') ? `0${normalized.slice(2)}` : normalized;
}
