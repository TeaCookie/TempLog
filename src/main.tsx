import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminKeySetup } from './readings/AdminKeySetup';
import { ManagerDashboard } from './readings/ManagerDashboard';
import { beginManagerSmsEnrollment, completeManagerSmsEnrollment, completePasswordReset, observeUser, sendManagerSmsEnrollment, sendPasswordResetEmail, signIn, signOutUser, SmsEnrollmentRequired, SmsSecondFactorRequired, verifyPasswordResetLink, type SignedInUser } from './auth';
import { PASSWORD_RESET_LINK_GUIDANCE_MESSAGE, parsePasswordResetLink, PasswordResetLinkError } from './password-reset';
import { PhoneNumberInput } from './phone-number-input';
import { toE164PhoneNumber, usPhoneValidationError } from './phone-number';
import { ReadingForm } from './readings/ReadingForm';

function App() {
  const [status, setStatus] = React.useState('Checking local services…');
  const [currentTime, setCurrentTime] = React.useState<string>();
  const [user, setUser] = React.useState<SignedInUser | null>(null);
  const [authReady, setAuthReady] = React.useState(false);
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [authError, setAuthError] = React.useState('');
  const [smsRequired, setSmsRequired] = React.useState(false);
  const [smsCode, setSmsCode] = React.useState('');
  const [smsPhone, setSmsPhone] = React.useState('');
  const [managerEnrollmentOpen, setManagerEnrollmentOpen] = React.useState(false);
  const [managerEnrollEmail, setManagerEnrollEmail] = React.useState('');
  const [managerEnrollPassword, setManagerEnrollPassword] = React.useState('');
  const [managerEnrollPhone, setManagerEnrollPhone] = React.useState('');
  const [managerEnrollCode, setManagerEnrollCode] = React.useState('');
  const [managerEnrollStep, setManagerEnrollStep] = React.useState<'email' | 'sms' | null>(null);
  const [managerEnrollStatus, setManagerEnrollStatus] = React.useState('');
  const [managerEnrollBusy, setManagerEnrollBusy] = React.useState(false);
  const [forgotPasswordOpen, setForgotPasswordOpen] = React.useState(false);
  const [forgotEmail, setForgotEmail] = React.useState('');
  const [forgotStatus, setForgotStatus] = React.useState('');
  const [forgotBusy, setForgotBusy] = React.useState(false);
  const [resetLinkCode, setResetLinkCode] = React.useState<string | null>(null);
  const [resetLinkEmail, setResetLinkEmail] = React.useState('');
  const [resetNewPassword, setResetNewPassword] = React.useState('');
  const [resetStatus, setResetStatus] = React.useState('');
  const [resetBusy, setResetBusy] = React.useState(false);

  React.useEffect(() => {
    const stopObserving = observeUser((signedInUser) => {
      setUser(signedInUser);
      setAuthReady(true);
    });
    let active = true;
    fetch('/api/health')
      .then(async (response) => {
        const result: { status: string; database: string; currentTime?: string } = await response.json();
        if (active) {
          setStatus(response.ok ? `API and ${result.database} database connected` : 'Service unavailable');
          setCurrentTime(result.currentTime);
        }
      })
      .catch(() => {
        if (active) setStatus('Service unavailable');
      });
    return () => {
      active = false;
      stopObserving();
    };
  }, []);

  // A reset link that lands back in the app (custom action URL) carries
  // mode=resetPassword and oobCode. Verify it once, then strip the code
  // from the URL so it does not linger in history or referrers. The
  // default Firebase-hosted reset page completes the reset itself and
  // continues back to this origin; expired or used codes there are
  // reported by Firebase, and the same guidance is shown here.
  React.useEffect(() => {
    const link = parsePasswordResetLink(window.location.search);
    if (!link) return;
    setResetLinkCode(link.oobCode);
    let active = true;
    const stripResetLinkFromUrl = () => {
      const url = new URL(window.location.href);
      url.searchParams.delete('mode');
      url.searchParams.delete('oobCode');
      url.searchParams.delete('apiKey');
      url.searchParams.delete('lang');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    };
    void verifyPasswordResetLink(link.oobCode)
      .then(({ email }) => {
        if (!active) return;
        setResetLinkEmail(email);
        stripResetLinkFromUrl();
      })
      .catch(() => {
        if (!active) return;
        setResetLinkCode(null);
        setResetStatus(PASSWORD_RESET_LINK_GUIDANCE_MESSAGE);
        stripResetLinkFromUrl();
      });
    return () => { active = false; };
  }, []);

  React.useEffect(() => {
    if (!user) return;
    const remaining = user.sessionExpiresAt - Date.now();
    if (remaining <= 0) {
      void submitSignOut();
      return;
    }
    const timer = window.setTimeout(() => { void submitSignOut(); }, remaining);
    return () => window.clearTimeout(timer);
  }, [user]);

  async function submitSignIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError('');
    try {
      setUser(await signIn(email, password, smsRequired ? smsCode : undefined));
      setPassword('');
      setSmsRequired(false);
      setSmsCode('');
    } catch (error) {
      if (error instanceof SmsSecondFactorRequired) {
        setSmsRequired(true);
        setSmsPhone(error.phoneNumber);
        setSmsCode('');
      } else if (error instanceof SmsEnrollmentRequired) {
        setManagerEnrollmentOpen(true);
        setManagerEnrollEmail(email);
        setManagerEnrollStatus('This manager account has no SMS second factor yet. Enroll SMS verification below, then sign in again. If enrollment fails, you can retry here without recreating the account.');
      } else {
        setAuthError(error instanceof Error ? error.message : 'Sign-in failed');
      }
    }
  }

  async function submitForgotPassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setForgotStatus('');
    setForgotBusy(true);
    try {
      // Identical confirmation for manager and recorder accounts, and for
      // emails with no account, so this cannot be used to enumerate users.
      const result = await sendPasswordResetEmail(forgotEmail);
      setForgotStatus(result.message);
    } catch (error) {
      setForgotStatus(error instanceof Error ? error.message : 'We could not send the password reset email right now. Try again later.');
    } finally {
      setForgotBusy(false);
    }
  }

  async function submitResetPassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resetLinkCode) return;
    setResetStatus('');
    setResetBusy(true);
    try {
      await completePasswordReset(resetLinkCode, resetNewPassword);
      setResetStatus('Your login password has been updated. Sign in with your new password. Your cryptographic passphrase, recovery key, and SMS verification setup are unchanged.');
      setResetLinkCode(null);
      setResetLinkEmail('');
      setResetNewPassword('');
    } catch (error) {
      setResetStatus(error instanceof PasswordResetLinkError
        ? PASSWORD_RESET_LINK_GUIDANCE_MESSAGE
        : error instanceof Error ? error.message : PASSWORD_RESET_LINK_GUIDANCE_MESSAGE);
      if (error instanceof PasswordResetLinkError) {
        setResetLinkCode(null);
        setResetLinkEmail('');
      }
    } finally {
      setResetBusy(false);
    }
  }

  async function submitSignOut() {
    await signOutUser();
    setUser(null);
  }

  async function submitBeginManagerEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const phoneError = usPhoneValidationError(managerEnrollPhone);
    if (phoneError) { setManagerEnrollStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(managerEnrollPhone)!;
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    setManagerEnrollStep('email');
    try {
      const step = await beginManagerSmsEnrollment(managerEnrollEmail, managerEnrollPassword, e164Phone);
      setManagerEnrollStep(step === 'email-verification-required' ? 'email' : 'sms');
      setManagerEnrollStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${managerEnrollEmail}, then return here and continue SMS setup.`
        : `SMS verification code sent to ${e164Phone}. Verify it to finish manager SMS enrollment.`);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'Could not start manager SMS enrollment.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  async function submitContinueManagerEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const phoneError = usPhoneValidationError(managerEnrollPhone);
    if (phoneError) { setManagerEnrollStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(managerEnrollPhone)!;
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    try {
      await sendManagerSmsEnrollment(e164Phone);
      setManagerEnrollStep('sms');
      setManagerEnrollCode('');
      setManagerEnrollStatus(`SMS verification code sent to ${e164Phone}. Verify it to finish manager SMS enrollment.`);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'Email verification is still required before SMS enrollment can continue.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  async function submitResendManagerSms() {
    const phoneError = usPhoneValidationError(managerEnrollPhone);
    if (phoneError) { setManagerEnrollStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(managerEnrollPhone)!;
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    try {
      await sendManagerSmsEnrollment(e164Phone);
      setManagerEnrollStep('sms');
      setManagerEnrollCode('');
      setManagerEnrollStatus(`A new SMS verification code was sent to ${e164Phone}.`);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'Could not send another SMS verification code.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  async function submitVerifyManagerEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    try {
      await completeManagerSmsEnrollment(managerEnrollCode);
      setManagerEnrollStatus('Manager SMS verification enrolled. Sign in now; you will enter an SMS code for daily sign-in on each new device or day.');
      setManagerEnrollPassword('');
      setManagerEnrollCode('');
      setManagerEnrollStep(null);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'SMS enrollment could not be completed. You can request a new code and retry without recreating the account.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  return (
    <>
      <header className="app-header">
        <div className="app-header-inner">
          <div className="brand-block">
            <h1 className="brand">TempLog</h1>
            <p className="brand-sub">Cooler temperature logging</p>
          </div>
          {user && (
            <div className="header-account">
              <p className="signed-in">Signed in as {user.email} ({user.role})</p>
              <button type="button" className="sign-out-button" onClick={() => void submitSignOut()}>Sign out</button>
            </div>
          )}
        </div>
      </header>
      <div className="service-status">
        <output aria-live="polite">{status}</output>
        {currentTime && <time data-testid="api-time" dateTime={currentTime}>API time: {new Date(currentTime).toLocaleString()}</time>}
      </div>
      {!authReady ? (
        <main className="page-narrow">
          <p role="status">Checking sign-in…</p>
        </main>
      ) : user ? (
        user.role === 'manager' ? (
          <main className="page-wide">
            <AdminKeySetup>
              {(context) => <ManagerDashboard {...context} />}
            </AdminKeySetup>
          </main>
        ) : (
          <main className="page-narrow">
            <ReadingForm requireKeyVerification />
            <PushProof heading="Hourly reminder notifications" showTestPush={false} showBackgroundOptIn={false} />
          </main>
        )
      ) : (
        <main className="page-narrow">
          <form className="panel stack-form auth-form" aria-label="Sign in" onSubmit={(event) => void submitSignIn(event)}>
            <h2>Sign in</h2>
            <label>
              Email
              <input autoComplete="username" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            <label>
              Password
              <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={smsRequired} />
            </label>
            {smsRequired && <label>
              SMS code sent to {smsPhone}
              <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={smsCode} onChange={(event) => setSmsCode(event.target.value)} required />
            </label>}
            <div id="sms-recaptcha" aria-hidden="true" />
            {authError && <p role="alert">{authError}</p>}
            <button type="submit">{smsRequired ? 'Verify code' : 'Sign in'}</button>
          </form>
          {resetLinkCode !== null && (
            <form className="panel stack-form auth-form" aria-label="Reset password" onSubmit={(event) => void submitResetPassword(event)}>
              <h2>Reset password</h2>
              {resetLinkEmail
                ? <p>Choose a new login password for {resetLinkEmail}. This changes only your sign-in password, not your cryptographic passphrase or recovery key. SMS verification is still required when you sign in.</p>
                : <p>Check your sign-in email, then choose a new login password. This changes only your sign-in password, not your cryptographic passphrase or recovery key.</p>}
              <label>
                New login password
                <input autoComplete="new-password" type="password" value={resetNewPassword} onChange={(event) => setResetNewPassword(event.target.value)} required disabled={resetBusy} />
              </label>
              {resetStatus && <p role="status">{resetStatus}</p>}
              <button type="submit" disabled={resetBusy}>{resetBusy ? 'Working…' : 'Set new password'}</button>
            </form>
          )}
          {resetLinkCode === null && resetStatus && (
            <div className="panel stack-form auth-form" role="status">
              <p>{resetStatus}</p>
              <button type="button" onClick={() => { setForgotPasswordOpen(true); setForgotEmail(resetLinkEmail || email); setForgotStatus(''); }}>
                Request a new password reset email
              </button>
            </div>
          )}
          <button type="button" className="enroll-toggle" onClick={() => { setForgotPasswordOpen(!forgotPasswordOpen); if (!forgotPasswordOpen) setForgotEmail(email); setForgotStatus(''); }}>
            {forgotPasswordOpen ? 'Hide password reset' : 'Forgot password?'}
          </button>
          {forgotPasswordOpen && (
            <form className="panel stack-form auth-form" aria-label="Forgot password" onSubmit={(event) => void submitForgotPassword(event)}>
              <h2>Forgot password</h2>
              <p>Enter your account email and we will send a password reset link. This resets only your login password. It does not change your cryptographic passphrase, recovery key, or SMS verification setup.</p>
              <label>
                Email
                <input autoComplete="email" type="email" value={forgotEmail} onChange={(event) => setForgotEmail(event.target.value)} required />
              </label>
              {forgotStatus && <p role="status">{forgotStatus}</p>}
              <button type="submit" disabled={forgotBusy}>{forgotBusy ? 'Working…' : 'Send password reset email'}</button>
            </form>
          )}
          <button type="button" className="enroll-toggle" onClick={() => { setManagerEnrollmentOpen(!managerEnrollmentOpen); setManagerEnrollStatus(''); }}>
            {managerEnrollmentOpen ? 'Hide manager SMS enrollment' : 'New manager? Enroll SMS verification'}
          </button>
          {managerEnrollmentOpen && (
            <form className="panel stack-form auth-form" aria-label="Manager SMS enrollment" onSubmit={(event) => void (
              !managerEnrollStep ? submitBeginManagerEnrollment(event)
              : managerEnrollStep === 'email' ? submitContinueManagerEnrollment(event)
              : submitVerifyManagerEnrollment(event)
            )}>
              <h2>Manager SMS enrollment</h2>
              <div id="manager-mfa-recaptcha" aria-hidden="true" />
              {!managerEnrollStep ? (
                <>
                  <label>
                    Manager email
                    <input autoComplete="email" type="email" value={managerEnrollEmail} onChange={(event) => setManagerEnrollEmail(event.target.value)} required />
                  </label>
                  <label>
                    Manager password
                    <input autoComplete="current-password" type="password" value={managerEnrollPassword} onChange={(event) => setManagerEnrollPassword(event.target.value)} required />
                  </label>
                  <label>
                    Phone number
                    <PhoneNumberInput value={managerEnrollPhone} onChange={setManagerEnrollPhone} required />
                  </label>
                </>
              ) : managerEnrollStep === 'email' ? (
                <p>Verify the email sent to {managerEnrollEmail}, if needed, then continue. If SMS setup previously failed, continuing retries the SMS request without creating another account.</p>
              ) : (
                <label>
                  SMS verification code sent to {toE164PhoneNumber(managerEnrollPhone) ?? managerEnrollPhone}
                  <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={managerEnrollCode} onChange={(event) => setManagerEnrollCode(event.target.value)} required />
                </label>
              )}
              {managerEnrollStatus && <p role="status">{managerEnrollStatus}</p>}
              <button type="submit" disabled={managerEnrollBusy}>
                {managerEnrollBusy ? 'Working…' : !managerEnrollStep
                  ? 'Start SMS enrollment and send code'
                  : managerEnrollStep === 'email' ? 'Continue / retry SMS'
                  : 'Verify SMS and finish enrollment'}
              </button>
              {managerEnrollStep === 'sms' && (
                <button type="button" disabled={managerEnrollBusy} onClick={() => void submitResendManagerSms()}>
                  Send a new SMS code
                </button>
              )}
            </form>
          )}
        </main>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
