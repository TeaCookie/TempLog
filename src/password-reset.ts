// Self-service login password reset (#122), shared by manager and recorder
// sign-in. This seam only talks to the account-authentication provider
// (Firebase in deployed environments). It never receives or touches
// cryptographic material: a login password reset must not change a manager's
// cryptographic passphrase, personal recovery key, manager identity, owner
// status, or session-key envelopes (spec sections 6.1 and 7.1), and SMS MFA
// enrollment is untouched, so the daily SMS second factor still applies
// after a reset.

export const PASSWORD_RESET_CONFIRMATION_MESSAGE =
  'If an account exists for that email, a password reset link has been sent. Check your inbox and follow the link to choose a new login password.';

export const PASSWORD_RESET_LINK_GUIDANCE_MESSAGE =
  'This password reset link is invalid, expired, or has already been used. Request a new password reset email and try again.';

export const PASSWORD_RESET_SENT_FAILURE_MESSAGE =
  'We could not send the password reset email right now. Try again later.';

export const PASSWORD_RESET_WEAK_PASSWORD_MESSAGE =
  'Choose a stronger login password and try again.';

export type PasswordResetAdapter = {
  sendPasswordResetEmail(email: string, redirectUrl: string): Promise<void>;
  verifyPasswordResetCode(oobCode: string): Promise<string>;
  confirmPasswordReset(oobCode: string, newPassword: string): Promise<void>;
};

export class PasswordResetLinkError extends Error {
  constructor(readonly code: string) {
    super(PASSWORD_RESET_LINK_GUIDANCE_MESSAGE);
    this.name = 'PasswordResetLinkError';
  }
}

export class PasswordResetRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordResetRequestError';
  }
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

const LINK_ERROR_CODES = new Set([
  'auth/expired-action-code',
  'auth/invalid-action-code',
  'auth/missing-action-code',
]);

// Provider errors that would reveal whether an account exists (or is
// disabled). The request flow swallows these and returns the same
// confirmation as for a known account, so the UI cannot be used to
// enumerate emails.
const NON_ENUMERATING_REQUEST_CODES = new Set([
  'auth/user-not-found',
  'auth/user-disabled',
  'auth/invalid-credential',
]);

export function normalizePasswordResetEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidPasswordResetEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizePasswordResetEmail(email));
}

// The continue URL handed to the provider after the hosted reset page
// finishes. Firebase requires this origin to be allowlisted for the
// project; the app origin (scheme + host + port, no path) is that URL.
export function passwordResetRedirectUrl(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PasswordResetRequestError(PASSWORD_RESET_SENT_FAILURE_MESSAGE);
  }
  return url.origin;
}

// Firebase reset links carry mode=resetPassword and oobCode. The hosted
// Firebase page consumes them itself; this parses links that land back in
// the app (custom action URL) so the app can complete the reset in-app and
// show guidance for expired, invalid, or already-used codes.
export function parsePasswordResetLink(search: string): { oobCode: string } | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (params.get('mode') !== 'resetPassword') return null;
  const oobCode = params.get('oobCode')?.trim();
  return oobCode ? { oobCode } : null;
}

export function createPasswordResetService(
  adapter: PasswordResetAdapter,
  options: { redirectUrl: string },
) {
  return {
    // Returns the identical confirmation for known and unknown emails.
    // Only a malformed email address (which says nothing about whether an
    // account exists) or a provider-wide failure is surfaced as an error.
    async requestPasswordReset(email: string): Promise<{ message: string }> {
      const normalized = normalizePasswordResetEmail(email);
      if (!isValidPasswordResetEmail(normalized)) {
        throw new PasswordResetRequestError('Enter a valid email address, then request a password reset again.');
      }
      try {
        await adapter.sendPasswordResetEmail(normalized, options.redirectUrl);
      } catch (error) {
        if (NON_ENUMERATING_REQUEST_CODES.has(errorCode(error))) {
          return { message: PASSWORD_RESET_CONFIRMATION_MESSAGE };
        }
        if (errorCode(error) === 'auth/invalid-email') {
          throw new PasswordResetRequestError('Enter a valid email address, then request a password reset again.');
        }
        throw new PasswordResetRequestError(PASSWORD_RESET_SENT_FAILURE_MESSAGE);
      }
      return { message: PASSWORD_RESET_CONFIRMATION_MESSAGE };
    },

    async verifyResetLink(oobCode: string): Promise<{ email: string }> {
      const code = oobCode.trim();
      if (!code) throw new PasswordResetLinkError('auth/missing-action-code');
      try {
        return { email: await adapter.verifyPasswordResetCode(code) };
      } catch (error) {
        throw new PasswordResetLinkError(errorCode(error) || 'auth/invalid-action-code');
      }
    },

    async completePasswordReset(oobCode: string, newPassword: string): Promise<void> {
      const code = oobCode.trim();
      if (!code) throw new PasswordResetLinkError('auth/missing-action-code');
      if (!newPassword) {
        throw new PasswordResetRequestError('Enter a new login password.');
      }
      try {
        await adapter.confirmPasswordReset(code, newPassword);
      } catch (error) {
        const codeValue = errorCode(error);
        if (codeValue === 'auth/weak-password') {
          throw new PasswordResetRequestError(PASSWORD_RESET_WEAK_PASSWORD_MESSAGE);
        }
        if (LINK_ERROR_CODES.has(codeValue) || NON_ENUMERATING_REQUEST_CODES.has(codeValue)) {
          throw new PasswordResetLinkError(codeValue);
        }
        throw new PasswordResetLinkError(codeValue || 'auth/invalid-action-code');
      }
    },
  };
}
