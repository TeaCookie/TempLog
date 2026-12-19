import React from 'react';
import {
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
 * Shared SMS enrollment form for managers and recorders (#134). Replaces the
 * duplicated fused email+SMS step UI formerly in main.tsx and
 * ManagerRecorders.tsx. Email verification and SMS enrollment are separate
 * steps with separate actions: continuing after verifying never re-sends
 * the verification email, resending it is its own button, and provider
 * errors surface with their Firebase codes. The enrollment intent
 * (email + phone, never the password) survives a refresh so enrollment can
 * resume cleanly; already-enrolled accounts finish as success.
 */
export type SmsEnrollmentKind = 'manager' | 'recorder';

type EnrollmentFns = {
  begin(email: string, password: string, phone: string): Promise<SmsMfaStep>;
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
    begin: (email, _password, phone) => beginPrimaryManagerSmsEnrollment(email, phone),
    sendSms: sendPrimaryManagerSmsEnrollment,
    complete: completePrimaryManagerSmsEnrollment,
    resendEmailVerification: resendPrimaryManagerEmailVerification,
    checkEmailVerified: checkPrimaryManagerEmailVerified,
  },
  recorder: {
    begin: (email, _password, phone) => beginPrimaryRecorderSmsEnrollment(email, phone),
    sendSms: sendPrimaryRecorderSmsEnrollment,
    complete: completePrimaryRecorderSmsEnrollment,
    resendEmailVerification: resendPrimaryRecorderEmailVerification,
    checkEmailVerified: checkPrimaryRecorderEmailVerified,
  },
};

type Step = 'credentials' | 'email' | 'sms' | 'done';

export function SmsEnrollmentForm(props: {
  kind: SmsEnrollmentKind;
  heading?: string;
  initialEmail?: string;
  initialPhone?: string;
  /** Prefills the password field (sign-in routing already proved it once). */
  initialPassword?: string;
  /** When set (sign-in just failed for lack of SMS, or a manager just created
   * the account), enrollment starts immediately with these credentials. */
  autoStart?: { email: string; password: string; phone: string };
  /**
   * 'primary' (#139 self-enrollment): enroll on the retained first-factor
   * primary session — no credentials step, and completion establishes the
   * session via the parent's onDone handler. 'secondary' (default):
   * throwaway-app enrollment that ends with "sign in now" (the inline
   * manager-enrolls-recorder flow, where a different account enrolls).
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
  const [phone, setPhone] = React.useState(props.initialPhone ?? '');
  const [code, setCode] = React.useState('');
  const [step, setStep] = React.useState<Step>('credentials');
  const [status, setStatus] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const autoStarted = React.useRef(false);

  const applyStep = React.useCallback((result: SmsMfaStep, forEmail: string, forPhone: string) => {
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
      setStatus(`Verify the email sent to ${forEmail} first. There is no rush: this step and SMS setup are separate, and you can resend the verification email below if needed.`);
      return;
    }
    setStep('sms');
    setCode('');
    setStatus(`SMS verification code sent to ${forPhone}. Enter it to finish ${label.toLowerCase()} SMS enrollment.`);
  }, [label, props]);

  const runBegin = React.useCallback(async (forEmail: string, forPassword: string, forPhone: string) => {
    const phoneError = usPhoneValidationError(forPhone);
    if (phoneError) { setStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(forPhone)!;
    setStatus('');
    setBusy(true);
    saveSmsEnrollmentIntent({ kind: props.kind, email: forEmail, phoneNumber: e164Phone });
    try {
      const result = await fns.begin(forEmail, forPassword, e164Phone);
      applyStep(result, forEmail, e164Phone);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not start SMS enrollment.');
    } finally {
      setBusy(false);
    }
  }, [applyStep, fns, props.kind]);

  // Resume hints + one-time auto-start from a just-failed sign-in / create.
  React.useEffect(() => {
    if (props.autoStart && !autoStarted.current) {
      autoStarted.current = true;
      setEmail(props.autoStart.email);
      setPhone(props.autoStart.phone);
      void runBegin(props.autoStart.email, props.autoStart.password, props.autoStart.phone);
      return;
    }
    const intent = loadSmsEnrollmentIntent();
    if (intent && intent.kind === props.kind) {
      setEmail((current) => current || intent.email);
      setPhone((current) => current || intent.phoneNumber);
      // Primary mode has no password to resume with (#139): the signed-in
      // session is authoritative, so only prefill the phone. A lost
      // session surfaces the adapter's "sign in again" error on submit.
      if (!isPrimary) {
        setStatus('Enrollment was started before this page was refreshed. Enter your password to resume where it left off; a verified email or enrolled phone is kept, not restarted.');
      }
    }
    // Mount-only resume/auto-start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submitBegin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await runBegin(email, password, phone);
    setPassword('');
  }

  async function submitContinueToSms(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus('');
    setBusy(true);
    try {
      const result = await fns.sendSms(phone);
      applyStep(result, email, phone);
    } catch (error) {
      if (error instanceof EmailVerificationRequiredError) {
        setStatus(`${error.message} Use “Resend verification email” below if the link did not arrive.`);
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
      setStatus(verified
        ? 'This email address is verified. Continue to SMS setup below.'
        : `A new verification email was sent to ${email}. Click the link in it, then continue to SMS setup.`);
      if (verified) setStep('email');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not resend the verification email.');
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
      setStatus(error instanceof Error ? error.message : 'Could not send another SMS verification code.');
    } finally {
      setBusy(false);
    }
  }

  async function submitVerifySms(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus('');
    setBusy(true);
    try {
      await fns.complete(code);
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
      setStatus(error instanceof Error ? error.message : 'SMS enrollment could not be completed. You can request a new code and retry without recreating the account.');
    } finally {
      setBusy(false);
    }
  }

  const heading = props.heading ?? `${label} SMS enrollment`;
  const recaptchaId = props.kind === 'manager' ? 'manager-mfa-recaptcha' : 'recorder-mfa-recaptcha';

  if (step === 'credentials' && isPrimary) {
    // #139 self-enrollment: already signed in on the primary session, so
    // there is no password to re-enter — just the phone to enroll. The
    // password state stays empty and the primary adapter ignores it.
    return (
      <form className="panel stack-form auth-form" aria-label={heading} onSubmit={(event) => void submitBegin(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>You&rsquo;re signed in as {email}. Enroll SMS verification for this account — when you finish, you&rsquo;ll stay signed in with no second SMS code afterwards.</p>
        <label>
          Phone number
          <PhoneNumberInput value={phone} onChange={setPhone} required disabled={busy} />
        </label>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Start SMS enrollment'}</button>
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
        <label>
          Phone number
          <PhoneNumberInput value={phone} onChange={setPhone} required disabled={busy} />
        </label>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Start SMS enrollment'}</button>
      </form>
    );
  }

  if (step === 'email') {
    return (
      <form className="panel stack-form auth-form" aria-label={`${heading} — verify email`} onSubmit={(event) => void submitContinueToSms(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>Step 1 of 2: verify your email. Click the verification link sent to {email}, then continue here. SMS setup is the next, separate step.</p>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'I verified my email — continue to SMS setup'}</button>
        <button type="button" disabled={busy} onClick={() => void submitResendEmail()}>
          Resend verification email
        </button>
      </form>
    );
  }

  if (step === 'sms') {
    return (
      <form className="panel stack-form auth-form" aria-label={`${heading} — verify SMS`} onSubmit={(event) => void submitVerifySms(event)}>
        <h2>{heading}</h2>
        <div id={recaptchaId} aria-hidden="true" />
        <p>Step 2 of 2: enter the SMS code.</p>
        <label>
          SMS verification code sent to {phone}
          <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={code} onChange={(event) => setCode(event.target.value)} required disabled={busy} />
        </label>
        {status && <p role="status">{status}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Verify SMS and finish enrollment'}</button>
        <button type="button" disabled={busy} onClick={() => void submitResendSms()}>
          Send a new SMS code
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
