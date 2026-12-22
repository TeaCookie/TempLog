import { deleteApp, getApp, getApps, initializeApp } from 'firebase/app';
import { authTimeFromIdToken, decideMeFailure, enrollmentCompletionAction, enrollmentRouteForRole, shouldHoldForPrimaryEnrollment, type EnrollmentRoute } from './auth-session.js';
import { createSmsMfaEnrollment, SmsEnrollmentError, type RecorderMfaStep, type SmsMfaStep } from './recorder-mfa.js';

export { enrollmentRouteForRole, type EnrollmentRoute } from './auth-session.js';
export {
  EMAIL_VERIFIED_SIGNAL_KEY,
  EmailVerificationRequiredError,
  SmsEnrollmentError,
  clearSmsEnrollmentIntent,
  isEnrollmentSessionEnded,
  loadSmsEnrollmentIntent,
  saveSmsEnrollmentIntent,
} from './recorder-mfa.js';
import {
  applyActionCode,
  checkActionCode,
  confirmPasswordReset as firebaseConfirmPasswordReset,
  connectAuthEmulator,
  getAuth,
  inMemoryPersistence,
  getMultiFactorResolver,
  multiFactor,
  reload,
  onAuthStateChanged,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  RecaptchaVerifier,
  sendEmailVerification,
  sendPasswordResetEmail as firebaseSendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  verifyPasswordResetCode as firebaseVerifyPasswordResetCode,
} from 'firebase/auth';
import {
  createPasswordResetService,
  passwordResetRedirectUrl,
  type PasswordResetAdapter,
} from './password-reset.js';

export type SignedInUser = { uid: string; email: string; role: 'manager' | 'recorder'; isOwner?: boolean; sessionExpiresAt: number };

export class SmsSecondFactorRequired extends Error {
  constructor(readonly phoneNumber: string) {
    super(`Enter the SMS code sent to ${phoneNumber}`);
  }
}

export class SmsEnrollmentRequired extends Error {
  /**
   * `role` comes from the role custom claim in the account's own ID token
   * (#134, set at recorder creation / manager provisioning); routing must
   * use it (recorders go to recorder enrollment, managers to manager
   * enrollment). 'unknown' (no claim — e.g. accounts created before claims
   * existed) means the UI must let the user choose. The server exposes no
   * role lookup before SMS verification.
   */
  constructor(
    readonly role: 'manager' | 'recorder' | 'unknown' = 'unknown',
    readonly email?: string,
    /**
     * True when the primary first-factor session was retained for in-place
     * enrollment (#139): the form enrolls on that session and completion
     * establishes it directly, with no second SMS or manual re-sign-in.
     * False keeps the legacy throwaway-session enrollment (sign in again
     * afterwards).
     */
    readonly primarySession: boolean = false,
  ) {
    super('SMS enrollment is required before this account can sign in.');
  }
  get route(): EnrollmentRoute {
    return enrollmentRouteForRole(this.role);
  }
}

/**
 * Internal: /me rejected a first-factor session. Status 401 means the SMS
 * second factor is missing/invalid (enrollment routing applies); 403 means
 * the account has no active TempLog role (disabled or never provisioned)
 * and must be treated as unauthenticated, never routed to enrollment.
 */
class SecondFactorRejectedError extends Error {
  constructor(readonly status: number) {
    super(status === 403
      ? 'This account has no active TempLog role.'
      : 'A valid SMS second factor is required');
  }
}

/** Role for enrollment routing from the caller's own ID token claims (#134). */
async function roleFromIdTokenClaims(): Promise<'manager' | 'recorder' | 'unknown'> {
  try {
    const result = await firebaseAuth().currentUser?.getIdTokenResult(false);
    const role = result?.claims.role;
    return role === 'manager' || role === 'recorder' ? role : 'unknown';
  } catch {
    return 'unknown';
  }
}

let pendingSmsSignIn: {
  email: string;
  resolver: ReturnType<typeof getMultiFactorResolver>;
  verificationId: string;
} | undefined;

/**
 * First-factor session retained for in-place primary enrollment (#139):
 * set when /me rejects a first-factor sign-in for lack of a phone factor
 * (401) instead of signing out, cleared when enrollment completes into a
 * session, when the fallback daily sign-in is driven, or on cancel.
 * The password is kept in memory only for that fallback re-drive; it is
 * never persisted. While set, observeUser must not bounce the held
 * session over the expected 401s.
 */
let pendingPrimaryEnrollment: {
  email: string;
  role: 'manager' | 'recorder' | 'unknown';
  password: string;
} | undefined;

/**
 * Cross-tab enrollment flag (#149): primary auth persistence is shared
 * across tabs, but pendingPrimaryEnrollment above is per-tab memory.
 * Without this flag a second tab (e.g. the verification-link tab)
 * would run observeUser's /me retry sequence and sign the shared
 * session out mid-enrollment in the first tab, surfacing as a
 * spurious "session has ended" on completion. The enrolling tab
 * stamps it at sign-in routing; every clear of the pending flag also
 * clears it; other tabs hold only while the stamp is fresh (see
 * shouldHoldForPrimaryEnrollment).
 */
const PRIMARY_ENROLLMENT_FLAG_KEY = 'templog.primary-enrollment-active';

function markPrimaryEnrollmentActive(): void {
  try { localStorage.setItem(PRIMARY_ENROLLMENT_FLAG_KEY, String(Date.now())); } catch { /* storage unavailable: own-tab hold still applies */ }
}

function clearPrimaryEnrollmentActive(): void {
  try { localStorage.removeItem(PRIMARY_ENROLLMENT_FLAG_KEY); } catch { /* storage unavailable */ }
}

function primaryEnrollmentFlagTimestamp(): number | null {
  try {
    const raw = localStorage.getItem(PRIMARY_ENROLLMENT_FLAG_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function holdForPrimaryEnrollment(): boolean {
  return shouldHoldForPrimaryEnrollment(
    pendingPrimaryEnrollment !== undefined,
    primaryEnrollmentFlagTimestamp(),
    Date.now(),
  );
}


const useFakeProvider = import.meta.env.VITE_AUTH_PROVIDER !== 'firebase';
const fakeTokenKey = 'templog.fake-auth-token';

const emulatorHost = import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST as string | undefined;
const emulatorConnected = new WeakSet<object>();

/**
 * Local Firebase Auth emulator (#136 UI test harness): when
 * VITE_FIREBASE_AUTH_EMULATOR_HOST is set (e.g. "localhost:9099"), point
 * every Auth instance — primary and secondary enrollment apps — at the
 * emulator. Unset in real deployments, where this is a no-op.
 */
function connectEmulatorIfConfigured(auth: ReturnType<typeof getAuth>): void {
  if (!emulatorHost || emulatorConnected.has(auth)) return;
  emulatorConnected.add(auth);
  try {
    connectAuthEmulator(auth, `http://${emulatorHost}`, { disableWarnings: true });
  } catch { /* already connected or emulator URL invalid: real Auth still loads */ }
}

function firebaseAuth() {
  const config = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
  };
  const app = getApps().length ? getApp() : initializeApp(config);
  const auth = getAuth(app);
  connectEmulatorIfConfigured(auth);
  return auth;
}

async function currentFakeUser(): Promise<SignedInUser | null> {
  const token = localStorage.getItem(fakeTokenKey);
  if (!token) return null;
  const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    localStorage.removeItem(fakeTokenKey);
    return null;
  }
  return (await response.json() as { user: SignedInUser }).user;
}

async function verifyFirebaseSignIn(forceRefresh = false): Promise<SignedInUser> {
  // forceRefresh (#139): post-enrollment establishment must mint the token
  // issued after the factor enrolled, not serve the cached pre-enrollment
  // token that lacks the phone second-factor claim.
  const token = await firebaseAuth().currentUser?.getIdToken(forceRefresh);
  if (!token) throw new Error('The API could not verify your sign-in');
  // Report the sign-in BEFORE /api/auth/me: for recorders the login-event
  // records this sign-in's SMS auth_time as the single active device
  // session stamp (revoking any prior device), while /api/auth/me enforces
  // that stamp on every request. Checking me first rejects every fresh
  // recorder sign-in whose auth_time differs from the stored stamp — a new
  // day, a new incognito window, or after sign-out — with a misleading
  // second-factor error. Awaited, but best-effort: /api/auth/me still has
  // the final say on whether the sign-in is accepted.
  await fetch('/api/auth/login-event', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    .catch(() => undefined);
  const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    // No sign-out here: callers decide — the first-factor caller routes
    // to enrollment (or rejects a role-less account), and the MFA-resolve
    // caller must not lose its just-verified session to a transient
    // stamp lag (#135).
    throw new SecondFactorRejectedError(response.status);
  }
  return (await response.json() as { user: SignedInUser }).user;
}

export async function signIn(email: string, password: string, smsCode?: string): Promise<SignedInUser> {
  if (useFakeProvider) {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) throw new Error((await response.json() as { error: string }).error);
    const result = await response.json() as { token: string; user: SignedInUser };
    localStorage.setItem(fakeTokenKey, result.token);
    return result.user;
  }

  const auth = firebaseAuth();
  if (pendingSmsSignIn && pendingSmsSignIn.email === email.trim().toLowerCase()) {
    if (!smsCode) throw new SmsSecondFactorRequired('your registered phone');
    const credential = PhoneAuthProvider.credential(pendingSmsSignIn.verificationId, smsCode);
    const assertion = PhoneMultiFactorGenerator.assertion(credential);
    await pendingSmsSignIn.resolver.resolveSignIn(assertion);
    pendingSmsSignIn = undefined;
    const resolvedUser = await verifyFirebaseSignIn();
    pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
    return resolvedUser;
  }
  pendingSmsSignIn = undefined;

  try {
    await signInWithEmailAndPassword(auth, email, password);
    try {
      const signedInUser = await verifyFirebaseSignIn();
      pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
      return signedInUser;
    } catch (verifyError) {
      // First factor succeeded but the server rejected the session because no
      // phone second factor is enrolled yet: route to enrollment, not a dead
      // end — role-aware (#134), so recorders never open the manager form.
      if (verifyError instanceof SecondFactorRejectedError) {
        // Read the claim before any sign-out clears the current user.
        const role = verifyError.status === 403 ? 'unknown' : await roleFromIdTokenClaims();
        if (verifyError.status === 403) {
          // No active role (disabled/unprovisioned): unauthenticated,
          // never an enrollment route.
          pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
          await signOut(auth).catch(() => undefined);
          throw new Error('This account has no active TempLog role. If you expected access, ask your manager to check your account.');
        }
        // #139: retain the first-factor session for in-place enrollment
        // instead of signing out. observeUser holds the session while
        // pendingPrimaryEnrollment is set; completion establishes it
        // directly (see establishSessionAfterPrimaryEnrollment).
        pendingPrimaryEnrollment = {
          email: email.trim().toLowerCase(),
          role,
          password,
        };
        markPrimaryEnrollmentActive();
        throw new SmsEnrollmentRequired(role, email.trim().toLowerCase(), true);
      }
      throw verifyError;
    }
  } catch (error) {
    if (error instanceof SmsEnrollmentRequired) throw error;
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'auth/multi-factor-auth-required') {
      throw error;
    }

    const resolver = getMultiFactorResolver(auth, error as Parameters<typeof getMultiFactorResolver>[1]);
    const phoneHint = resolver.hints.find((hint) => hint.factorId === PhoneMultiFactorGenerator.FACTOR_ID);
    if (!phoneHint || !('phoneNumber' in phoneHint) || typeof phoneHint.phoneNumber !== 'string') {
      const role = await roleFromIdTokenClaims();
      pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
      await signOut(auth).catch(() => undefined);
      throw new SmsEnrollmentRequired(role, email.trim().toLowerCase());
    }

    const recaptcha = new RecaptchaVerifier(auth, 'sms-recaptcha', { size: 'invisible' });
    try {
      const verificationId = await new PhoneAuthProvider(auth).verifyPhoneNumber(
        { multiFactorHint: phoneHint, session: resolver.session },
        recaptcha,
      );
      pendingSmsSignIn = { email: email.trim().toLowerCase(), resolver, verificationId };
      throw new SmsSecondFactorRequired(phoneHint.phoneNumber);
    } finally {
      recaptcha.clear();
    }
  }
}

/**
 * Send the verification email with the link landing back in this app
 * (?mode=verifyEmail&oobCode=...) instead of the Firebase-hosted
 * action page: the app applies the code (applyEmailVerificationLink),
 * then renders from the account's verified state and prompts straight
 * into the phone/SMS seam. Shared by both enrollment adapters.
 */
async function sendEnrollmentVerificationEmail(user: Parameters<typeof sendEmailVerification>[0]): Promise<void> {
  // Force a fresh ID token first: the enrollment session can sit on the
  // verify-email step past the cached token's lifetime, and a revoked or
  // ended entry session should fail here with its real code instead of as
  // an opaque sendOobCode 400 from the send itself.
  await user.getIdToken(true);
  return sendEmailVerification(user, {
    url: `${window.location.origin}${window.location.pathname}`,
    handleCodeInApp: true,
  });
}

function createFirebaseSmsEnrollment(kind: 'recorder' | 'manager') {
  const displayName = kind === 'manager' ? 'Manager phone' : 'Recorder phone';
  const appName = kind === 'manager' ? 'templog-manager-enrollment' : 'templog-recorder-enrollment';
  const recaptchaId = kind === 'manager' ? 'manager-mfa-recaptcha' : 'recorder-mfa-recaptcha';
  return createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email, password) {
      const app = initializeApp(firebaseAuth().app.options, appName);
    const auth = getAuth(app);
    connectEmulatorIfConfigured(auth);
    try {
      await setPersistence(auth, inMemoryPersistence);
      const credential = await signInWithEmailAndPassword(auth, email, password);
      const user = credential.user;
      return {
        async isEmailVerified() {
          await reload(user);
          return user.emailVerified;
        },
        sendEmailVerification: () => sendEnrollmentVerificationEmail(user),
        async sendSmsCode(phoneNumber: string) {
          const session = await multiFactor(user).getSession();
          const recaptcha = new RecaptchaVerifier(auth, recaptchaId, { size: 'invisible' });
          try {
            return await new PhoneAuthProvider(auth).verifyPhoneNumber({ phoneNumber, session }, recaptcha);
          } finally {
            recaptcha.clear();
          }
        },
        async enrollSmsCode(verificationId: string, code: string) {
          const phoneCredential = PhoneAuthProvider.credential(verificationId, code);
          const assertion = PhoneMultiFactorGenerator.assertion(phoneCredential);
          await multiFactor(user).enroll(assertion, displayName);
        },
        async enrolledPhoneNumbers() {
          // Lets enrollment resume idempotently (#134): an already-enrolled
          // phone (for example after the reported mid-flow manual fix) is
          // success, not a restart. Provider errors propagate to the
          // caller's typed wrapper.
          const factors = multiFactor(user).enrolledFactors;
          return factors
            .filter((factor) => factor.factorId === PhoneMultiFactorGenerator.FACTOR_ID && 'phoneNumber' in factor)
            .map((factor) => String((factor as unknown as { phoneNumber: unknown }).phoneNumber));
        },
        async close() {
          await signOut(auth).catch(() => undefined);
          await deleteApp(app).catch(() => undefined);
        },
      };
    } catch (error) {
      await deleteApp(app).catch(() => undefined);
      throw error;
    }
    },
  });
}

/**
 * In-place self-enrollment on the primary session (#139). The adapter's
 * "sign-in" step requires the retained first-factor session to belong to
 * the enrolling email and otherwise does nothing (the password is never
 * re-asked); close() is a no-op so the shared state machine's routine
 * cancels cannot sign the primary session out from under the form. The
 * secondary-app factory above remains for enrollment started without a
 * retained sign-in session (the sign-in page's manual enrollment and
 * resuming from an email-verification link in a fresh tab).
 */
function createFirebasePrimarySmsEnrollment(kind: 'recorder' | 'manager') {
  const displayName = kind === 'manager' ? 'Manager phone' : 'Recorder phone';
  const recaptchaId = kind === 'manager' ? 'manager-mfa-recaptcha' : 'recorder-mfa-recaptcha';
  return createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email) {
      const auth = firebaseAuth();
      const user = auth.currentUser;
      if (!user || user.email?.toLowerCase() !== email.trim().toLowerCase()) {
        throw new SmsEnrollmentError(
          'Your sign-in session has ended (for example after a page refresh). Sign in again to finish SMS enrollment; any progress already saved with Firebase, such as a verified email or an enrolled phone, will resume where it left off.',
        );
      }
      return {
        async isEmailVerified() {
          await reload(user);
          return user.emailVerified;
        },
        sendEmailVerification: () => sendEnrollmentVerificationEmail(user),
        async sendSmsCode(phoneNumber: string) {
          const session = await multiFactor(user).getSession();
          const recaptcha = new RecaptchaVerifier(auth, recaptchaId, { size: 'invisible' });
          try {
            return await new PhoneAuthProvider(auth).verifyPhoneNumber({ phoneNumber, session }, recaptcha);
          } finally {
            recaptcha.clear();
          }
        },
        async enrollSmsCode(verificationId: string, code: string) {
          const phoneCredential = PhoneAuthProvider.credential(verificationId, code);
          const assertion = PhoneMultiFactorGenerator.assertion(phoneCredential);
          await multiFactor(user).enroll(assertion, displayName);
        },
        async enrolledPhoneNumbers() {
          const factors = multiFactor(user).enrolledFactors;
          return factors
            .filter((factor) => factor.factorId === PhoneMultiFactorGenerator.FACTOR_ID && 'phoneNumber' in factor)
            .map((factor) => String((factor as unknown as { phoneNumber: unknown }).phoneNumber));
        },
        // The primary session must survive enrollment steps and
        // completion (#139): it becomes the established signed-in session.
        async close() { /* deliberately a no-op on the primary session */ },
      };
    },
  });
}

const recorderMfaEnrollment = createFirebaseSmsEnrollment('recorder');
const managerMfaEnrollment = createFirebaseSmsEnrollment('manager');
const primaryRecorderEnrollment = createFirebasePrimarySmsEnrollment('recorder');
const primaryManagerEnrollment = createFirebasePrimarySmsEnrollment('manager');

export async function beginRecorderSmsEnrollment(email: string, password: string): Promise<RecorderMfaStep> {
  return recorderMfaEnrollment.begin(email, password);
}

export async function sendRecorderSmsEnrollment(phoneNumber: string): Promise<RecorderMfaStep> {
  return recorderMfaEnrollment.sendSms(phoneNumber);
}

export async function completeRecorderSmsEnrollment(code: string): Promise<void> {
  await recorderMfaEnrollment.complete(code);
}

export async function resendRecorderEmailVerification(): Promise<boolean> {
  return recorderMfaEnrollment.resendEmailVerification();
}

export async function checkRecorderEmailVerified(): Promise<boolean> {
  return recorderMfaEnrollment.checkEmailVerified();
}

export async function cancelRecorderSmsEnrollment(): Promise<void> {
  await recorderMfaEnrollment.cancel();
}

export async function beginManagerSmsEnrollment(email: string, password: string): Promise<SmsMfaStep> {
  return managerMfaEnrollment.begin(email, password);
}

export async function sendManagerSmsEnrollment(phoneNumber: string): Promise<SmsMfaStep> {
  return managerMfaEnrollment.sendSms(phoneNumber);
}

export async function completeManagerSmsEnrollment(code: string): Promise<void> {
  await managerMfaEnrollment.complete(code);
}

export async function resendManagerEmailVerification(): Promise<boolean> {
  return managerMfaEnrollment.resendEmailVerification();
}

export async function checkManagerEmailVerified(): Promise<boolean> {
  return managerMfaEnrollment.checkEmailVerified();
}

export async function cancelManagerSmsEnrollment(): Promise<void> {
  await managerMfaEnrollment.cancel();
}

// Primary-session self-enrollment (#139): same steps as the secondary
// flow, but on the retained first-factor session — no password re-entry.
export async function beginPrimaryRecorderSmsEnrollment(email: string): Promise<SmsMfaStep> {
  return primaryRecorderEnrollment.begin(email, '');
}

export async function sendPrimaryRecorderSmsEnrollment(phoneNumber: string): Promise<SmsMfaStep> {
  return primaryRecorderEnrollment.sendSms(phoneNumber);
}

export async function completePrimaryRecorderSmsEnrollment(code: string): Promise<void> {
  await primaryRecorderEnrollment.complete(code);
}

export async function resendPrimaryRecorderEmailVerification(): Promise<boolean> {
  return primaryRecorderEnrollment.resendEmailVerification();
}

export async function checkPrimaryRecorderEmailVerified(): Promise<boolean> {
  return primaryRecorderEnrollment.checkEmailVerified();
}

export async function beginPrimaryManagerSmsEnrollment(email: string): Promise<SmsMfaStep> {
  return primaryManagerEnrollment.begin(email, '');
}

export async function sendPrimaryManagerSmsEnrollment(phoneNumber: string): Promise<SmsMfaStep> {
  return primaryManagerEnrollment.sendSms(phoneNumber);
}

export async function completePrimaryManagerSmsEnrollment(code: string): Promise<void> {
  await primaryManagerEnrollment.complete(code);
}

export async function resendPrimaryManagerEmailVerification(): Promise<boolean> {
  return primaryManagerEnrollment.resendEmailVerification();
}

export async function checkPrimaryManagerEmailVerified(): Promise<boolean> {
  return primaryManagerEnrollment.checkEmailVerified();
}

/**
 * Complete #139 primary enrollment into an authenticated session.
 * Enrolling issues a fresh token carrying the phone second factor while
 * keeping the first-factor sign-in's auth_time (verified against the
 * emulator), so forcing a refresh and reporting the login-event before
 * /me establishes the session with no second SMS and no re-sign-in.
 * If a provider's post-enrollment token still lacks an accepted second
 * factor (401), fall back to auto-driving the daily SMS sign-in with
 * the retained in-memory credentials — one extra code, thrown as
 * SmsSecondFactorRequired with the code already sent, and zero manual
 * re-entry.
 */
export async function establishSessionAfterPrimaryEnrollment(): Promise<SignedInUser> {
  const pending = pendingPrimaryEnrollment;
  if (!pending || !firebaseAuth().currentUser) {
    throw new SmsEnrollmentError(
      'Your sign-in session has ended (for example after a page refresh). Sign in again to finish SMS enrollment.',
    );
  }
  try {
    const establishedUser = await verifyFirebaseSignIn(true);
    pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
    return establishedUser;
  } catch (error) {
    if (error instanceof SecondFactorRejectedError && enrollmentCompletionAction(error.status) === 'daily-fallback') {
      pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
      return signIn(pending.email, pending.password);
    }
    if (error instanceof SecondFactorRejectedError && error.status === 403) {
      pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
      await signOut(firebaseAuth()).catch(() => undefined);
      throw new Error('This account has no active TempLog role. If you expected access, ask your manager to check your account.');
    }
    // Transient/other failures keep the pending context so the held
    // session is not bounced; the form can be reopened to retry.
    throw error;
  }
}

/** Abandon in-place enrollment (#139): drop the held first-factor session. */
export async function cancelPrimaryEnrollmentSession(): Promise<void> {
  pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
  await primaryManagerEnrollment.cancel().catch(() => undefined);
  await primaryRecorderEnrollment.cancel().catch(() => undefined);
  if (!useFakeProvider) {
    await signOut(firebaseAuth()).catch(() => undefined);
  }
}

/**
 * Apply an email-verification link that landed back in the app
 * (?mode=verifyEmail&oobCode=..., see sendEnrollmentVerificationEmail).
 * Returns the verified account's email so the UI can open enrollment
 * already at the phone/SMS seam for that account. checkActionCode runs
 * first so an invalid/expired code fails before anything is applied.
 */
export async function applyEmailVerificationLink(code: string): Promise<{ email: string }> {
  if (useFakeProvider) {
    throw new Error('Email verification links are not available with the local test sign-in.');
  }
  const auth = firebaseAuth();
  const info = await checkActionCode(auth, code);
  const email = info.data.email ?? '';
  await applyActionCode(auth, code);
  return { email };
}

export async function beginSmsEnrollment(
  kind: 'manager' | 'recorder',
  email: string,
  password: string,
): Promise<SmsMfaStep> {
  return kind === 'manager'
    ? beginManagerSmsEnrollment(email, password)
    : beginRecorderSmsEnrollment(email, password);
}

function notifyServerSignOut(token: string | null | undefined): void {
  if (!token) return;
  // Best-effort and dispatched, not awaited: ending the #32 hourly
  // reminders needs the server to clear the active recorder session, but
  // local sign-out must never wait on (or be trapped by) the network.
  // keepalive lets the report finish even if the app is closed right
  // after signing out.
  void fetch('/api/auth/logout-event', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    keepalive: true,
  }).catch(() => undefined);
}

export async function signOutUser(): Promise<void> {
  pendingSmsSignIn = undefined;
  pendingPrimaryEnrollment = undefined; clearPrimaryEnrollmentActive();
  await recorderMfaEnrollment.cancel();
  await managerMfaEnrollment.cancel().catch(() => undefined);
  await primaryRecorderEnrollment.cancel().catch(() => undefined);
  await primaryManagerEnrollment.cancel().catch(() => undefined);
  if (useFakeProvider) {
    notifyServerSignOut(localStorage.getItem(fakeTokenKey));
    localStorage.removeItem(fakeTokenKey);
    return;
  }
  const auth = firebaseAuth();
  notifyServerSignOut(await auth.currentUser?.getIdToken().catch(() => null));
  await signOut(auth);
}

export function observeUser(callback: (user: SignedInUser | null) => void): () => void {
  if (useFakeProvider) {
    let active = true;
    void currentFakeUser()
      .then((user) => { if (active) callback(user); })
      .catch(() => { if (active) callback(null); });
    return () => { active = false; };
  }

  let knownUser: SignedInUser | null = null;
  let lastLoginEventStamp: string | undefined;
  const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

  return onAuthStateChanged(firebaseAuth(), async (firebaseUser) => {
    if (!firebaseUser) {
      knownUser = null;
      callback(null);
      return;
    }
    if (holdForPrimaryEnrollment()) {
      // #139: the first-factor session is held for in-place enrollment.
      // /me would 401 until enrollment completes, and the retry/sign-out
      // path below must not bounce the session out from under the form.
      // The cross-tab flag (#149) extends the hold to tabs that never
      // set the pending flag in their own memory.
      callback(null);
      return;
    }
    // Record the login-event before /me whenever the SMS auth_time changed
    // (#135): onAuthStateChanged fires as soon as MFA resolves, possibly
    // before signIn()'s own login-event lands, and /me would then reject
    // the fresh stamp as a stale device session. auth_time is stable
    // across token refreshes, so this posts once per actual sign-in.
    const postLoginEvent = async (token: string): Promise<void> => {
      const stamp = `${firebaseUser.uid}:${authTimeFromIdToken(token) ?? ''}`;
      if (stamp === lastLoginEventStamp) return;
      lastLoginEventStamp = stamp;
      await fetch('/api/auth/login-event', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
        .catch(() => undefined);
    };
    try {
      let token = await firebaseUser.getIdToken();
      await postLoginEvent(token);
      for (let attempt = 0; ; attempt += 1) {
        // Re-checked per attempt (#139): this handler may have entered
        // just before signIn() set the pending flag, and the retry
        // sequence must not sign the held session out mid-enrollment.
        if (holdForPrimaryEnrollment()) {
          callback(null);
          return;
        }
        let response: Response;
        try {
          response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
        } catch {
          // Network failure is transient (#135): keep any known user and
          // never sign the Firebase session out over it.
          callback(knownUser);
          return;
        }
        if (response.ok) {
          knownUser = (await response.json() as { user: SignedInUser }).user;
          callback(knownUser);
          return;
        }
        const decision = decideMeFailure(response.status, attempt);
        if (decision === 'retry') {
          // Post-MFA stamp lag window: refresh the token, re-post the
          // login-event, and look again before even considering sign-out.
          await wait(600);
          token = await firebaseUser.getIdToken(true).catch(() => token);
          lastLoginEventStamp = undefined;
          await postLoginEvent(token);
          continue;
        }
        if (decision === 'sign-out') {
          knownUser = null;
          await signOut(firebaseAuth()).catch(() => undefined);
          callback(null);
          return;
        }
        // Transient (503/5xx): keep the session; re-emit the last known
        // user so a just-verified recorder is not bounced to sign-in.
        // (403 never reaches here: decideMeFailure signs out on it.)
        callback(knownUser);
        return;
      }
    } catch {
      callback(knownUser);
    }
  });
}

export async function getApiToken(): Promise<string | null> {
  if (useFakeProvider) return localStorage.getItem(fakeTokenKey);
  return firebaseAuth().currentUser?.getIdToken() ?? null;
}

// Self-service login password reset (#122). Client-only: no server
// endpoint. The Firebase adapter sends the provider reset email with the
// app origin as the continue URL; confirming a code changes only the
// Firebase login password. It never touches the cryptographic passphrase,
// recovery keys, manager identities, or session-key envelopes, and SMS MFA
// enrollment is unchanged, so sign-in still requires the SMS second factor.
const firebasePasswordResetAdapter: PasswordResetAdapter = {
  sendPasswordResetEmail: (email, redirectUrl) =>
    firebaseSendPasswordResetEmail(firebaseAuth(), email, { url: redirectUrl, handleCodeInApp: false }),
  verifyPasswordResetCode: (oobCode) => firebaseVerifyPasswordResetCode(firebaseAuth(), oobCode),
  confirmPasswordReset: (oobCode, newPassword) =>
    firebaseConfirmPasswordReset(firebaseAuth(), oobCode, newPassword),
};

// Local test seam for the fake provider (local development only; the
// server refuses the fake provider in production). There is no mail
// transport and, by design, no server endpoint to apply a new password to,
// so this adapter only models the reset-link lifecycle (single-use codes
// with expiry) in localStorage. The deployed Firebase path above is the
// authoritative reset; the injected-adapter tests in
// password-reset.test.ts model a provider account store end to end.
const fakePasswordResetCodesKey = 'templog.fake-password-reset-codes';
type FakePasswordResetRecord = { email: string; expiresAt: number; used: boolean };

function readFakePasswordResetCodes(): Record<string, FakePasswordResetRecord> {
  try {
    return JSON.parse(localStorage.getItem(fakePasswordResetCodesKey) ?? '{}') as Record<string, FakePasswordResetRecord>;
  } catch {
    return {};
  }
}

function writeFakePasswordResetCodes(codes: Record<string, FakePasswordResetRecord>): void {
  localStorage.setItem(fakePasswordResetCodesKey, JSON.stringify(codes));
}

function fakePasswordResetError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const fakePasswordResetAdapter: PasswordResetAdapter = {
  async sendPasswordResetEmail(email) {
    const codes = readFakePasswordResetCodes();
    codes[crypto.randomUUID()] = { email, expiresAt: Date.now() + 60 * 60 * 1000, used: false };
    writeFakePasswordResetCodes(codes);
  },
  async verifyPasswordResetCode(oobCode) {
    const record = readFakePasswordResetCodes()[oobCode];
    if (!record || record.used) throw fakePasswordResetError('auth/invalid-action-code');
    if (record.expiresAt <= Date.now()) throw fakePasswordResetError('auth/expired-action-code');
    return record.email;
  },
  async confirmPasswordReset(oobCode) {
    const codes = readFakePasswordResetCodes();
    const record = codes[oobCode];
    if (!record || record.used) throw fakePasswordResetError('auth/invalid-action-code');
    if (record.expiresAt <= Date.now()) throw fakePasswordResetError('auth/expired-action-code');
    codes[oobCode] = { ...record, used: true };
    writeFakePasswordResetCodes(codes);
  },
};

function passwordResetService() {
  const origin = typeof window === 'undefined' ? 'http://localhost:3000' : window.location.origin;
  return createPasswordResetService(
    useFakeProvider ? fakePasswordResetAdapter : firebasePasswordResetAdapter,
    { redirectUrl: passwordResetRedirectUrl(origin) },
  );
}

// Returns the identical non-enumerating confirmation whether or not the
// email belongs to a manager or recorder account.
export async function sendPasswordResetEmail(email: string): Promise<{ message: string }> {
  return passwordResetService().requestPasswordReset(email);
}

export async function verifyPasswordResetLink(oobCode: string): Promise<{ email: string }> {
  return passwordResetService().verifyResetLink(oobCode);
}

export async function completePasswordReset(oobCode: string, newPassword: string): Promise<void> {
  await passwordResetService().completePasswordReset(oobCode, newPassword);
}
