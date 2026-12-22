// SMS second-factor enrollment flow, shared by recorders and managers (#71, #134).
// The recorder-named exports are kept for compatibility; new code should use
// the generic `SmsMfa*` names / `createSmsMfaEnrollment`.
//
// #134 fix shape: email verification and SMS enrollment are separate steps
// with separate actions. `begin` sends the verification email once when the
// address is unverified; `sendSms` never blindly re-sends it (that masked
// every other Firebase error behind "verify again" and caused the reported
// loop). Resending verification is an explicit `resendEmailVerification`
// action. The phone number is asked for only after the email is verified
// (`phone-required` from `begin`, then `sendSms(phone)`), so it is never
// collected — or persisted — before that seam. Already-enrolled accounts
// resume idempotently instead of restarting enrollment. Firebase error
// codes are preserved on thrown errors (`SmsEnrollmentError.code`) so the
// UI can surface the real cause. The live session still lives in memory
// on a secondary Firebase app, so a refresh ends it; the saved enrollment
// *intent* (email + role kind only, never the password or phone) lets the
// UI offer a clean one-click resume after a refresh instead of a dead loop.

import { toE164PhoneNumber, usPhoneValidationError } from './phone-number.js';

/**
 * Normalize a phone entry to E.164 before it reaches Firebase (#133).
 * Forms validate first to show the error inline; this backstop keeps
 * every caller honest and fails with the same message, never a late
 * Firebase format error.
 */
function e164PhoneNumber(phoneNumber: string): string {
  const normalized = toE164PhoneNumber(phoneNumber);
  if (!normalized) throw new Error(usPhoneValidationError(phoneNumber) ?? 'Enter a valid US phone number.');
  return normalized;
}

export type RecorderMfaSession = {
  isEmailVerified(): Promise<boolean>;
  sendEmailVerification(): Promise<void>;
  sendSmsCode(phoneNumber: string): Promise<string>;
  enrollSmsCode(verificationId: string, code: string): Promise<void>;
  close(): Promise<void>;
  /** Phone numbers already enrolled as second factors, when the provider can report them. */
  enrolledPhoneNumbers?(): Promise<string[]>;
};

export type RecorderMfaAdapter = {
  signInWithEmailAndPassword(email: string, password: string): Promise<RecorderMfaSession>;
};

export type RecorderMfaStep = 'email-verification-required' | 'phone-required' | 'sms-sent' | 'already-enrolled';

export type SmsMfaSession = RecorderMfaSession;
export type SmsMfaAdapter = RecorderMfaAdapter;
export type SmsMfaStep = RecorderMfaStep;

/** Typed enrollment failure carrying the provider (Firebase) error code when one exists. */
export class SmsEnrollmentError extends Error {
  readonly code: string | undefined;
  constructor(message: string, options: { code?: string; cause?: unknown } = {}) {
    super(message);
    this.name = 'SmsEnrollmentError';
    this.code = options.code;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

/** The email address is not verified yet. Distinct from a provider failure: no SMS was attempted. */
export class EmailVerificationRequiredError extends SmsEnrollmentError {
  constructor(email?: string) {
    super(
      email
        ? `Verify the email address ${email} first (use the verification link we sent), then continue to SMS setup.`
        : 'Verify the email address first (use the verification link we sent), then continue to SMS setup.',
    );
    this.name = 'EmailVerificationRequiredError';
  }
}

export function firebaseErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

/**
 * True when an enrollment action failed because the in-memory session is
 * gone (page refresh, discarded mobile tab, another tab/device). The UI
 * recovers from this by returning to the credentials step: re-entering
 * the password re-creates the session, and `begin` then resumes from
 * Firebase-side state (verified email / enrolled phone) instead of
 * restarting the account setup.
 */
export function isEnrollmentSessionEnded(error: unknown): boolean {
  return error instanceof SmsEnrollmentError && /session has ended/.test(error.message);
}

/**
 * localStorage key signalled (by the tab that applied an email
 * verification link) so other open tabs showing the email step can
 * re-check account state and advance without a manual Continue press.
 * The `storage` event fires only in other tabs, which is exactly the
 * cross-tab callback the verification link needs.
 */
export const EMAIL_VERIFIED_SIGNAL_KEY = 'templog.email-verified';

/**
 * Provider codes whose raw messages (e.g. a bare Identity Toolkit 400
 * from the verification-email send) tell the user nothing actionable.
 * Mapped messages still carry the code in the suffix and on `.code`, so
 * the real cause stays visible while the guidance says what to do next.
 * The token messages deliberately say "session has ended" so the UI's
 * ended-session recovery (back to the credentials step) applies.
 */
const PROVIDER_GUIDANCE_MESSAGES: Record<string, string> = {
  'auth/too-many-requests':
    'Too many attempts right now. Wait a few minutes, then try again.',
  'auth/invalid-user-token':
    'Your enrollment session has ended. Sign in again and retry enrollment.',
  'auth/user-token-expired':
    'Your enrollment session has ended. Sign in again and retry enrollment.',
  'auth/id-token-expired':
    'Your enrollment session has ended. Sign in again and retry enrollment.',
  'auth/invalid-id-token':
    'Your enrollment session has ended. Sign in again and retry enrollment.',
};

/** Wrap a provider error without masking it: guidance (or same message), code preserved. */
export function toSmsEnrollmentError(error: unknown): SmsEnrollmentError {
  if (error instanceof SmsEnrollmentError) return error;
  const code = firebaseErrorCode(error);
  const guidance = code ? PROVIDER_GUIDANCE_MESSAGES[code] : undefined;
  const message = guidance ?? (error instanceof Error ? error.message : 'SMS enrollment failed.');
  return new SmsEnrollmentError(code ? `${message} (${code})` : message, { code, cause: error });
}

function isAlreadyEnrolledError(error: unknown): boolean {
  const code = firebaseErrorCode(error) ?? '';
  const message = error instanceof Error ? error.message : '';
  return /already.*enroll/i.test(code) || /already.*enroll/i.test(message);
}

export function createSmsMfaEnrollment(adapter: SmsMfaAdapter) {
  let session: SmsMfaSession | undefined;
  let verificationId: string | undefined;
  let pendingPhoneNumber: string | undefined;
  let pendingEmail: string | undefined;

  async function cancel(): Promise<void> {
    const activeSession = session;
    session = undefined;
    verificationId = undefined;
    pendingPhoneNumber = undefined;
    pendingEmail = undefined;
    await activeSession?.close().catch(() => undefined);
  }

  async function alreadyEnrolled(phoneNumber: string): Promise<boolean> {
    if (!session?.enrolledPhoneNumbers) return false;
    try {
      const numbers = await session.enrolledPhoneNumbers();
      return numbers.includes(phoneNumber);
    } catch {
      // A failed lookup must not block enrollment; the enroll attempt itself
      // stays idempotent via isAlreadyEnrolledError below.
      return false;
    }
  }

  /** Any phone factor already enrolled (used before a number is asked for). */
  async function anyEnrolled(): Promise<boolean> {
    if (!session?.enrolledPhoneNumbers) return false;
    try {
      return (await session.enrolledPhoneNumbers()).length > 0;
    } catch {
      return false;
    }
  }

  async function requireSession(): Promise<SmsMfaSession> {
    if (!session) {
      throw new SmsEnrollmentError(
        'Your enrollment session has ended (for example after a page refresh). Start enrollment again with your email and password; any progress already saved with Firebase, such as a verified email or an enrolled phone, will resume where it left off.',
      );
    }
    return session;
  }

  async function sendSms(phoneNumber: string): Promise<SmsMfaStep> {
    const active = await requireSession();
    const normalized = e164PhoneNumber(phoneNumber);
    pendingPhoneNumber = normalized;
    if (await alreadyEnrolled(normalized)) return 'already-enrolled';
    let verified: boolean;
    try {
      verified = await active.isEmailVerified();
    } catch (error) {
      throw toSmsEnrollmentError(error);
    }
    if (!verified) {
      // Separate step, no blind re-send: the caller offers an explicit
      // "resend verification email" action instead of masking real errors.
      throw new EmailVerificationRequiredError(pendingEmail);
    }
    try {
      verificationId = await active.sendSmsCode(normalized);
    } catch (error) {
      throw toSmsEnrollmentError(error);
    }
    return 'sms-sent';
  }

  return {
    // Establish the session and report the account's current seam. The
    // phone number is deliberately NOT collected here: unverified
    // accounts get the verification email, verified accounts are asked
    // for their number next (`phone-required`), and only then does
    // `sendSms(phone)` dispatch a code.
    async begin(email: string, password: string): Promise<SmsMfaStep> {
      await cancel();
      let signedIn: SmsMfaSession;
      try {
        signedIn = await adapter.signInWithEmailAndPassword(email, password);
      } catch (error) {
        throw toSmsEnrollmentError(error);
      }
      session = signedIn;
      pendingEmail = email;
      pendingPhoneNumber = undefined;
      try {
        if (await anyEnrolled()) {
          await cancel();
          return 'already-enrolled';
        }
        if (!await session.isEmailVerified()) {
          await session.sendEmailVerification();
          return 'email-verification-required';
        }
        return 'phone-required';
      } catch (error) {
        // Keep the session so the caller can retry the failing step (for
        // example after a failed SMS challenge send) without signing in again.
        throw toSmsEnrollmentError(error);
      }
    },
    sendSms,
    /** Explicit resend of the verification email; returns whether the address is now verified. */
    async resendEmailVerification(): Promise<boolean> {
      const active = await requireSession();
      try {
        if (await active.isEmailVerified()) return true;
        await active.sendEmailVerification();
        return false;
      } catch (error) {
        throw toSmsEnrollmentError(error);
      }
    },
    /** Re-check verification state (after the user clicks the email link) without sending anything. */
    async checkEmailVerified(): Promise<boolean> {
      const active = await requireSession();
      try {
        return await active.isEmailVerified();
      } catch (error) {
        throw toSmsEnrollmentError(error);
      }
    },
    hasActiveSession(): boolean {
      return session !== undefined;
    },
    async complete(code: string): Promise<void> {
      const active = await requireSession();
      if (pendingPhoneNumber && await alreadyEnrolled(pendingPhoneNumber)) {
        await cancel();
        return;
      }
      if (!verificationId) throw new SmsEnrollmentError('Request an SMS verification code before submitting it.');
      try {
        await active.enrollSmsCode(verificationId, code);
      } catch (error) {
        if (isAlreadyEnrolledError(error)) {
          await cancel();
          return;
        }
        throw toSmsEnrollmentError(error);
      }
      await cancel();
    },
    cancel,
  };
}

export const createRecorderMfaEnrollment = createSmsMfaEnrollment;

// Enrollment intent survives a refresh (email + role kind only — never
// the password, which the user re-enters to resume, and never the phone
// number: it is collected only at the post-verification seam and kept
// in memory for that session). Storage failures (private mode,
// non-browser test envs) degrade to "no saved intent".
const ENROLLMENT_INTENT_KEY = 'templog.sms-enrollment-intent';

export type SmsEnrollmentIntent = {
  kind: 'manager' | 'recorder';
  email: string;
  savedAt: number;
};

export function saveSmsEnrollmentIntent(intent: Omit<SmsEnrollmentIntent, 'savedAt'>): void {
  try {
    sessionStorage.setItem(ENROLLMENT_INTENT_KEY, JSON.stringify({ ...intent, savedAt: Date.now() }));
  } catch { /* in-memory only */ }
}

export function loadSmsEnrollmentIntent(): SmsEnrollmentIntent | null {
  try {
    const raw = sessionStorage.getItem(ENROLLMENT_INTENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SmsEnrollmentIntent>;
    if (parsed.kind !== 'manager' && parsed.kind !== 'recorder') return null;
    if (typeof parsed.email !== 'string') return null;
    // Legacy intents (pre-#149) may carry a phoneNumber field: ignore it —
    // the number is no longer persisted anywhere.
    return {
      kind: parsed.kind,
      email: parsed.email,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearSmsEnrollmentIntent(): void {
  try {
    sessionStorage.removeItem(ENROLLMENT_INTENT_KEY);
  } catch { /* nothing to clear */ }
}
