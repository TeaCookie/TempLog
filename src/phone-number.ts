/**
 * US phone number entry for SMS MFA enrollment (#133). Forms hold
 * national digits only and render a fixed `+1` prefix beside the input;
 * the value sent onward is the normalized `+1…` E.164 string Firebase
 * and the server require. Pasted full E.164 values (`+14155550123`,
 * `14155550123`) fold to the same national digits instead of doubling
 * the country code.
 */

/**
 * Reduce any input (typed, pasted, or autofilled) to national digits:
 * keep digits only, and drop a leading US country code `1` when the
 * result is exactly 11 digits.
 */
export function nationalPhoneDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/** Form error for a US phone entry, or null when it is acceptable. */
export function usPhoneValidationError(raw: string): string | null {
  const national = nationalPhoneDigits(raw);
  if (national.length !== 10) return 'Enter a 10-digit US phone number.';
  // NANP: area code and exchange cannot start with 0 or 1.
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(national)) return 'Enter a valid US phone number.';
  return null;
}

export function isValidUsPhoneNumber(raw: string): boolean {
  return usPhoneValidationError(raw) === null;
}

/** Normalized E.164 value (`+14155550123`), or null when invalid. */
export function toE164PhoneNumber(raw: string): string | null {
  if (!isValidUsPhoneNumber(raw)) return null;
  return `+1${nationalPhoneDigits(raw)}`;
}
