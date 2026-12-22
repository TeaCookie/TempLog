import React from 'react';
import {
  EMAIL_VERIFIED_SIGNAL_KEY,
  beginManagerSmsEnrollment,
  beginPrimaryManagerSmsEnrollment,
  beginPrimaryRecorderSmsEnrollment,
  beginRecorderSmsEnrollment,
  checkManagerEmailVerified,
  checkPrimaryManagerEmailVerified,
  checkPrimaryRecorderEmailVerified,
  checkRecorderEmailVerified,
  completeManagerSmsEnrollment,
  completePrimaryManagerSmsEnrollment,
  completePrimaryRecorderSmsEnrollment,
  completeRecorderSmsEnrollment,
  clearSmsEnrollmentIntent,
  isEnrollmentSessionEnded,
  loadSmsEnrollmentIntent,
  resendManagerEmailVerification,
  resendPrimaryManagerEmailVerification,
  resendPrimaryRecorderEmailVerification,
  resendRecorderEmailVerification,
  saveSmsEnrollmentIntent,
  sendManagerSmsEnrollment,
  sendPrimaryManagerSmsEnrollment,
  sendPrimaryRecorderSmsEnrollment,
  sendRecorderSmsEnrollment,
  EmailVerificationRequiredError,
} from './auth';
import type { SmsMfaStep } from './recorder-mfa';
import { PhoneNumberInput } from './phone-number-input';
import { toE164PhoneNumber, usPhoneValidationError } from './phone-number';

/**
 * Shared SMS enrollment form for managers and recorders (#134, #139, #149).
 *
 * The screen renders from the account's auth state, in waterfall order:
 * unverified email -> verification step (auto-advances when verified,
 * no Continue press); verified email -> phone-number step (the number
 * is asked for only here, never before, and never persisted); code
 * sent -> SMS step (a complete code submits itself). Resending the
 * verification email and the SMS code are explicit actions at their
 * seams. In primary mode (#139, after a sign-in that proved the
 * password) enrollment runs on the retained session — it checks state
 * on mount with no Start press — and completion establishes the
 * signed-in session. Secondary mode (manual enrollment, or resuming
 * from a verification link in a fresh tab) asks email + password once
 * to establish its session, then follows the same state steps. A lost
 * session recovers to the credentials step (secondary) or to a
 * sign-in-again prompt (primary) instead of dead-ending. The saved
 * enrollment intent holds only email + role kind.
 */
export type SmsEnrollmentKind = 'manager' | 'recorder';

type EnrollmentFns = {
  begin(email: string, password: string): Promise<SmsMfaStep>;
  sendSms(phone: string): Promise<SmsMfaStep>;
  complete(code: string): Promise<void>;
  resendEmailVerification(): Promise<boolean>;
  checkEmailVerified(): Promise<boolean>;
};

const FNS: Record<SmsEnrollmentKind, EnrollmentFns> = {
  manager: {
    begin: beginManagerSmsEnrollment,
    sendSms: sendManagerSmsEnrollment,
    complete: completeManagerSmsEnrollment,
    resendEmailVerification: resendManagerEmailVerification,
    checkEmailVerified: checkManagerEmailVerified,
  },
  recorder: {
    begin: beginRecorderSmsEnrollment,
    sendSms: sendRecorderSmsEnrollment,
    complete: completeRecorderSmsEnrollment,
    resendEmailVerification: resendRecorderEmailVerification,
    checkEmailVerified: checkRecorderEmailVerified,
  },
};

// Self-enrollment on the retained primary session (#139): the begin
// wrappers ignore the password argument (there is no password field in
// this mode) and require the signed-in session to match the email.
const PRIMARY_FNS: Record<SmsEnrollmentKind, EnrollmentFns> = {
  manager: {
    begin: (email, _password) => beginPrimaryManagerSmsEnrollment(email),
    sendSms: sendPrimaryManagerSmsEnrollment,
    complete: completePrimaryManagerSmsEnrollment,
    resendEmailVerification: resendPrimaryManagerEmailVerification,
    checkEmailVerified: checkPrimaryManagerEmailVerified,
  },
  recorder: {
    begin: (email, _password) => beginPrimaryRecorderSmsEnrollment(email),
    sendSms: sendPrimaryRecorderSmsEnrollment,
    complete: completePrimaryRecorderSmsEnrollment,
    resendEmailVerification: resendPrimaryRecorderEmailVerification,
    checkEmailVerified: checkPrimaryRecorderEmailVerified,
  },
};

type Step = 'credentials' | 'email' | 'phone' | 'sms' | 'done';

export function SmsEnrollmentForm(props: {
  kind: SmsEnrollmentKind;
  heading?: string;
  initialEmail?: string;
  /** Prefills the password field (sign-in routing already proved it once). */
  initialPassword?: string;
  /**
   * 'primary' (#139 self-enrollment): enroll on the retained first-factor
   * primary session — no credentials step and no Start press (state is
   * checked on mount), and completion establishes the session via the
   * parent's onDone handler. 'secondary' (default): throwaway-app
   * enrollment that asks email + password once and ends with
   * "sign in now" (manual enrollment / verification-link resume).
   */
  sessionMode?: 'primary' | 'secondary';
  /** Signed-in account email for primary mode (displayed, not editable). */
  primaryEmail?: string;
  onDone?: (message: string) => void;
}) {
  const isPrimary = props.sessionMode === 'primary';
  const fns = isPrimary ? PRIMARY_FNS[props.kind] : FNS[props.kind];
  const label = props.kind === 'manager' ? 'Manager' : 'Recorder';
  const [email, setEmail] = React.useState(props.initialEmail ?? props.primaryEmail ?? '');
  const [password, setPassword] = React.useState(props.initialPassword ?? '');
  // The phone number lives only in this state for the active session:
  // asked for at the post-verification seam, never prefilled from
  // storage, never persisted.
  const [phone, setPhone] = React.useState('');
  const [code, setCode] = React.useState('');
  const [step, setStep] = React.useState<Step>('credentials');
  const [status, setStatus] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [sessionEnded, setSessionEnded] = React.useState(false);
  const primaryStarted = React.useRef(false);
  // Latest-value refs for the state-driven advance check, which runs
  // from timers/listeners outside the render that created it.
  const emailRef = React.useRef(email);
  emailRef.current = email;
  const phoneRef = React.useRef(phone);
  phoneRef.current = phone;
  const busyRef = React.useRef(busy);
  busyRef.current = busy;
  const advanceInFlight = React.useRef(false);
  const verifyInFlight = React.useRef(false);

  const applyStep = React.useCallback((result: SmsMfaStep, forEmail: string, forPhone?: string) => {
    if (result === 'already-enrolled') {
      clearSmsEnrollmentIntent();
      setStep('done');
      const message = isPrimary
        ? `${label} SMS verification is already enrolled for this account. Finishing your sign-in…`
        : `${label} SMS verification is already enrolled for this account. Sign in now; you will enter an SMS code for daily sign-in on each new device or day.`;
      setStatus(message);
      props.onDone?.(message);
      return;
    }
    if (result === 'email-verification-required') {
      setStep('email');
      setStatus(`Verify the email sent to ${forEmail}. This page checks automatically — once the email is verified you will move straight to the phone-number step, no button press needed.`);
      return;
    }
    if (result === 'phone-required') {
      setStep('phone');
      setPhone('');
      setStatus('Your email is verified. Enter your phone number to receive an SMS verification code.');
      return;
    }
    setStep('sms');
    setCode('');
    setStatus(`SMS verification code sent to ${forPhone}. Enter it to finish ${label.toLowerCase()} SMS enrollment.`);
  }, [isPrimary, label, props]);

  // Session lost (refresh / discarded tab): secondary mode returns to
  // the credentials step (email kept, password re-entered, resume by
  // state); primary mode has no credentials step to return to, so it
  // shows the sign-in-again recovery instead of dead-ending.
  const recoverFromSessionEnded = React.useCallback((message: string) => {
    setStep('credentials');
    setPassword('');
    setCode('');
    if (isPrimary) setSessionEnded(true);
    setStatus(message);
  }, [isPrimary]);

  const sessionEndedMessage = 'Your setup session ended (for example after a page refresh). Progress already saved with Firebase — a verified email or an enrolled phone — is kept; resume where it left off.';

  // State-driven advance from the email step: re-check verification
  // and, once verified, move straight to the phone-number step. Silent
  // while still unverified; a lost session recovers as above.
  const advanceIfEmailVerified = React.useCallback(async () => {
    // Guarded only against overlapping advances, not the form's busy
    // flag: the resend path calls this while busy to move straight on.
    if (advanceInFlight.current) return;
    advanceInFlight.current = true;
    try {
      if (!await fns.checkEmailVerified()) return;
      setStep('phone');
      setPhone('');
      setStatus('Your email is verified. Enter your phone number to receive an SMS verification code.');
    } catch (error) {
      if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(isPrimary
          ? `${sessionEndedMessage} Sign in again to continue.`
          : `${sessionEndedMessage} Enter your password to resume.`);
      }
      // Other failures stay on this step; explicit Resend surfaces
      // its own error.
    } finally {
      advanceInFlight.current = false;
    }
  }, [fns, isPrimary, recoverFromSessionEnded]);

  const runBegin = React.useCallback(async (forEmail: string, forPassword: string) => {
    setStatus('');
    setBusy(true);
    saveSmsEnrollmentIntent({ kind: props.kind, email: forEmail });
    try {
      const result = await fns.begin(forEmail, forPassword);
      setSessionEnded(false);
      applyStep(result, forEmail);
    } catch (error) {
      if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(`${sessionEndedMessage} Sign in again to continue.`);
      } else {
        setStatus(error instanceof Error ? error.message : 'Could not start SMS enrollment.');
      }
    } finally {
      setBusy(false);
    }
  }, [applyStep, fns, props.kind, recoverFromSessionEnded]);

  // Mount: secondary mode offers the saved-intent resume hint (email
  // only — the phone is never stored); primary mode checks account
  // state immediately on the retained session, so the user lands
  // directly on their current seam (email, phone, or done) with no
  // Start press.
  React.useEffect(() => {
    const intent = loadSmsEnrollmentIntent();
    if (intent && intent.kind === props.kind) {
      setEmail((current) => current || intent.email);
      if (!isPrimary) {
        setStatus('Enrollment was started before this page was refreshed. Enter your password to resume where it left off; a verified email or enrolled phone is kept, not restarted.');
      }
    }
    if (isPrimary && !primaryStarted.current) {
      primaryStarted.current = true;
      void runBegin(props.primaryEmail ?? props.initialEmail ?? intent?.email ?? '', '');
    }
    // Mount-only resume/state check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Email step self-advance: check account state on entering the step,
  // whenever the tab regains focus/becomes visible, when another tab
  // signals it applied the verification link, and on a short poll.
  React.useEffect(() => {
    if (step !== 'email') return;
    const check = () => { void advanceIfEmailVerified(); };
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    const onStorage = (event: StorageEvent) => {
      if (event.key === EMAIL_VERIFIED_SIGNAL_KEY) check();
    };
    check();
    const interval = window.setInterval(check, 5000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('storage', onStorage);
    };
  }, [step, advanceIfEmailVerified]);

  async function submitBegin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await runBegin(email, password);
    setPassword('');
  }

  // Phone seam (reached only after verification): dispatch the code.
  async function submitPhone(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const phoneError = usPhoneValidationError(phone);
    if (phoneError) { setStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(phone)!;
    setStatus('');
    setBusy(true);
    try {
      const result = await fns.sendSms(e164Phone);
      applyStep(result, email, e164Phone);
    } catch (error) {
      if (error instanceof EmailVerificationRequiredError) {
        setStep('email');
        setStatus(`${error.message} Use “Resend verification email” below if the link did not arrive.`);
      } else if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(isPrimary
          ? `${sessionEndedMessage} Sign in again to continue.`
          : `${sessionEndedMessage} Enter your password to resume.`);
      } else {
        setStatus(error instanceof Error ? error.message : 'Could not send the SMS code.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitResendEmail() {
    setStatus('');
    setBusy(true);
    try {
      const verified = await fns.resendEmailVerification();
      if (verified) {
        setStatus('This email address is verified. Moving to the phone-number step…');
        await advanceIfEmailVerified();
      } else {
        setStatus(`A new verification email was sent to ${email}. Click the link in it; this page will move to the phone-number step automatically once the email is verified.`);
      }
    } catch (error) {
      if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(isPrimary
          ? `${sessionEndedMessage} Sign in again to continue.`
          : `${sessionEndedMessage} Enter your password to resume.`);
      } else {
        setStatus(error instanceof Error ? error.message : 'Could not resend the verification email.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitResendSms() {
    setStatus('');
    setBusy(true);
    try {
      const result = await fns.sendSms(phone);
      applyStep(result, email, phone);
      if (result === 'sms-sent') setStatus(`A new SMS verification code was sent to ${phone}.`);
    } catch (error) {
      if (error instanceof EmailVerificationRequiredError) {
        setStep('email');
        setStatus(`${error.message} Use “Resend verification email” below if the link did not arrive.`);
      } else if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(isPrimary
          ? `${sessionEndedMessage} Sign in again to continue.`
          : `${sessionEndedMessage} Enter your password to resume.`);
      } else {
        setStatus(error instanceof Error ? error.message : 'Could not send another SMS verification code.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function verifySmsCode(value: string) {
    // In-flight ref guard (not just the busy state mirror): auto-submit
    // on the 6th digit plus an immediate Enter/button press can both
    // fire before the busy state renders/commits. A second complete()
    // after the first cancelled the session would throw
    // session-ended and overwrite the success state.
    if (verifyInFlight.current) return;
    verifyInFlight.current = true;
    setStatus('');
    setBusy(true);
    try {
      await fns.complete(value);
      clearSmsEnrollmentIntent();
      const message = isPrimary
        ? `${label} SMS verification enrolled. You're signed in now — no need to sign in again or enter another SMS code.`
        : `${label} SMS verification enrolled. Sign in now; you will enter an SMS code for daily sign-in on each new device or day.`;
      setStatus(message);
      setStep('done');
      setCode('');
      setPassword('');
      props.onDone?.(message);
    } catch (error) {
      if (isEnrollmentSessionEnded(error)) {
        recoverFromSessionEnded(isPrimary
          ? `${sessionEndedMessage} Sign in again to continue.`
          : `${sessionEndedMessage} Enter your password to resume — if the phone already enrolled, you will be told so instead of being asked for a code again.`);
      } else {
        setStatus(error instanceof Error ? error.message : 'SMS enrollment could not be completed. You can request a new code and retry without recreating the account.');
      }
    } finally {
      verifyInFlight.current = false;
      setBusy(false);
    }
  }

  async function submitVerifySms(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await verifySmsCode(code);
  }

  // Secondary: back to credentials (password re-entry resumes by
  // state). Primary: re-check state on the retained session.
  function startOver() {
    if (isPrimary) {
      void runBegin(emailRef.current, '');
    } else {
      recoverFromSessionEnded('Enter your password to resume setup where it left off; a verified email or enrolled phone is kept, not restarted.');
    }
  }

  const heading = props.heading ?? `${label} SMS enrollment`;
  const recaptchaId = props.kind === 'manager' ? 'manager-mfa-recaptcha' : 'recorder-mfa-recaptcha';

  if (step === 'credentials' && isPrimary) {
    // #139 self-enrollment: the retained primary session is checked on
    // mount (no credentials, no Start press) and routed straight to
    // the current seam. This panel only shows while that check runs,
    // or after the session was lost.
    return (
      <form className="panel stack-form auth-form" aria-label={heading} onSubmit={(event) => event.preventDefault()}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        {sessionEnded ? (
          <>
            <p>You&rsquo;re signed in as {email}. Your setup session ended; signing in again resumes from your current state — when you finish, you&rsquo;ll stay signed in with no second SMS code afterwards.</p>
            {status && <p role="status">{status}</p>}
            <button type="button" onClick={() => window.location.reload()}>Back to sign-in</button>
          </>
        ) : (
          <>
            <p>You&rsquo;re signed in as {email}. Checking where setup left off…</p>
            {status && <p role="status">{status}</p>}
          </>
        )}
      </form>
    );
  }

  if (step === 'credentials') {
    return (
      <form className="panel stack-form auth-form" aria-label={heading} onSubmit={(event) => void submitBegin(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <label>
          {label} email
          <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required disabled={busy} />
        </label>
        <label>
          {label} password
          <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={busy} />
        </label>
        <p>Your phone number is asked for after your email is verified — not here.</p>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Continue'}</button>
      </form>
    );
  }

  if (step === 'email') {
    return (
      <form className="panel stack-form auth-form" aria-label={`${heading} — verify email`} onSubmit={(event) => event.preventDefault()}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>Step 1 of 3: verify your email. Click the verification link sent to {email}. The link returns here, and this page checks automatically — as soon as the email is verified you will move straight to entering your phone number, with nothing to press. You can leave and come back at any time; signing in again resumes from this same state.</p>
        {status && <p role="status">{status}</p>}
        <button type="button" disabled={busy} onClick={() => void submitResendEmail()}>
          Resend verification email
        </button>
        <button type="button" disabled={busy} onClick={startOver}>
          {isPrimary ? 'Check again' : 'Start over with email and password'}
        </button>
      </form>
    );
  }

  if (step === 'phone') {
    return (
      <form className="panel stack-form auth-form" aria-label={`${heading} — phone number`} onSubmit={(event) => void submitPhone(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>Step 2 of 3: your email is verified. Enter your phone number to receive an SMS verification code{isPrimary ? ' — when you finish, you’ll stay signed in with no second SMS code afterwards' : ''}.</p>
        <label>
          Phone number
          <PhoneNumberInput value={phone} onChange={setPhone} required disabled={busy} />
        </label>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Send SMS code'}</button>
        <button type="button" disabled={busy} onClick={startOver}>
          {isPrimary ? 'Check again' : 'Start over with email and password'}
        </button>
      </form>
    );
  }

  if (step === 'sms') {
    return (
      <form className="panel stack-form auth-form" aria-label={`${heading} — verify SMS`} onSubmit={(event) => void submitVerifySms(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>Step 3 of 3: enter the SMS code. A complete code submits itself.</p>
        <label>
          SMS verification code sent to {phone}
          <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={code} onChange={(event) => {
            const value = event.target.value;
            setCode(value);
            if (/^\d{6}$/.test(value)) void verifySmsCode(value);
          }} required disabled={busy} />
        </label>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Verify SMS and finish enrollment'}</button>
        <button type="button" disabled={busy} onClick={() => void submitResendSms()}>
          Send a new SMS code
        </button>
        <button type="button" disabled={busy} onClick={startOver}>
          {isPrimary ? 'Check again' : 'Start over with email and password'}
        </button>
      </form>
    );
  }

  return (
    <div className="panel stack-form auth-form" aria-label={`${heading} — done`}>
      <h2>{heading}</h2>
      {status && <p role="status">{status}</p>}
    </div>
  );
}
