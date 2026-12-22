import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminKeySetup } from './readings/AdminKeySetup';
import { ManagerDashboard } from './readings/ManagerDashboard';
import { applyEmailVerificationLink, cancelPrimaryEnrollmentSession, completePasswordReset, EMAIL_VERIFIED_SIGNAL_KEY, establishSessionAfterPrimaryEnrollment, observeUser, sendPasswordResetEmail, signIn, signOutUser, SmsEnrollmentRequired, SmsSecondFactorRequired, verifyPasswordResetLink, type SignedInUser } from './auth';
import { SmsEnrollmentForm, type SmsEnrollmentKind } from './SmsEnrollmentForm';
import { PASSWORD_RESET_LINK_GUIDANCE_MESSAGE, parsePasswordResetLink, PasswordResetLinkError } from './password-reset';
import { ReadingForm } from './readings/ReadingForm';
import { GraphPrototypes } from './prototypes/GraphPrototypes';
import { isPrototypePath } from './prototypes/routing';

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
  const [enrollmentOpen, setEnrollmentOpen] = React.useState(false);
  const [enrollmentKind, setEnrollmentKind] = React.useState<SmsEnrollmentKind>('manager');
  const [enrollmentChoiceNeeded, setEnrollmentChoiceNeeded] = React.useState(false);
  // #139: true only when sign-in retained the primary session for
  // in-place self-enrollment (completes straight into a session).
  const [enrollmentPrimary, setEnrollmentPrimary] = React.useState(false);
  const [enrollmentNotice, setEnrollmentNotice] = React.useState('');
  const [enrollmentPrefillEmail, setEnrollmentPrefillEmail] = React.useState('');
  // Guards the verifyEmail link effect against applying the same
  // single-use code twice (React StrictMode double-invokes effects in
  // dev; the second apply always fails and overwrote the success
  // notice with "invalid or expired").
  const appliedVerifyCodeRef = React.useRef<string | null>(null);
  const [enrollmentPrefillPassword, setEnrollmentPrefillPassword] = React.useState('');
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

  // An email-verification link lands back in the app
  // (mode=verifyEmail&oobCode=..., handleCodeInApp). Apply the code
  // here — this is the callback from the link press — then open
  // enrollment already at the phone-number seam for that account
  // (secondary mode: this fresh tab has no retained sign-in session,
  // so it asks for the password once, then resumes by state), and
  // signal other open tabs so a tab still showing the email step
  // advances itself. Strip the code from the URL either way.
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') !== 'verifyEmail') return;
    const code = params.get('oobCode');
    if (!code || appliedVerifyCodeRef.current === code) return;
    appliedVerifyCodeRef.current = code;
    // Strip first: a remounted effect (StrictMode dev double-invoke)
    // then sees no code to apply again. No `active` guard on the
    // state updates below — this is the root component, and the
    // simulated unmount must not swallow the one real result.
    const url = new URL(window.location.href);
    url.searchParams.delete('mode');
    url.searchParams.delete('oobCode');
    url.searchParams.delete('apiKey');
    url.searchParams.delete('lang');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    void applyEmailVerificationLink(code)
      .then(({ email }) => {
        try {
          localStorage.setItem(EMAIL_VERIFIED_SIGNAL_KEY, JSON.stringify({ email, at: Date.now() }));
        } catch { /* cross-tab signal only; this tab still proceeds */ }
        setEnrollmentOpen(true);
        setEnrollmentPrimary(false);
        setEnrollmentChoiceNeeded(true);
        setEnrollmentPrefillEmail(email);
        setEnrollmentNotice('Your email is verified. Enter your password below — setup resumes at the phone-number step, with no email step again. You can also leave and sign in later; setup resumes from this state.');
      })
      .catch(() => {
        setEnrollmentOpen(true);
        setEnrollmentPrimary(false);
        setEnrollmentChoiceNeeded(true);
        setEnrollmentNotice('That email verification link is invalid or has expired. Sign in below — or start SMS enrollment — and use “Resend verification email” to get a fresh link.');
      });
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
        // Role-aware routing (#134): recorders open recorder enrollment,
        // managers open manager enrollment; only an unknown role asks.
        const route = error.route;
        setEnrollmentKind(route === 'recorder' ? 'recorder' : 'manager');
        setEnrollmentChoiceNeeded(route === 'choice');
        setEnrollmentOpen(true);
        setEnrollmentPrimary(error.primarySession);
        setEnrollmentPrefillEmail(error.email ?? email);
        setEnrollmentPrefillPassword(password);
        setEnrollmentNotice(route === 'recorder'
          ? error.primarySession
            ? 'This recorder account has no SMS second factor yet. Enroll SMS verification below — you\'ll stay signed in, with no second SMS code afterwards (#139).'
            : 'This recorder account has no SMS second factor yet. Enroll SMS verification below, then sign in again. Setup resumes from the account’s current state — an already-verified email goes straight to the phone-number step, and no new account is created.'
          : route === 'manager'
            ? error.primarySession
              ? 'This manager account has no SMS second factor yet. Enroll SMS verification below — you\'ll stay signed in, with no second SMS code afterwards (#139).'
              : 'This manager account has no SMS second factor yet. Enroll SMS verification below, then sign in again. If enrollment fails, you can retry here without recreating the account.'
            : error.primarySession
              ? 'This account has no SMS second factor yet. Choose whether it is a manager or recorder account below, then enroll SMS verification — you\'ll stay signed in afterwards (#139).'
              : 'This account has no SMS second factor yet. Choose whether it is a manager or recorder account below, enroll SMS verification, then sign in again.');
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

  function handleEnrollmentToggle() {
    // Hiding a primary enrollment abandons the held first-factor
    // session (#139); hiding secondary enrollment just collapses the form.
    if (enrollmentOpen && enrollmentPrimary) {
      void cancelPrimaryEnrollmentSession();
    }
    setEnrollmentOpen(!enrollmentOpen);
    setEnrollmentPrimary(false);
    setEnrollmentNotice('');
    setEnrollmentChoiceNeeded(false);
    setEnrollmentKind('manager');
    setEnrollmentPrefillEmail(email);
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
              <p className="signed-in">Signed in as {user.email} ({user.isOwner ? 'owner' : user.role})</p>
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
          <button type="button" className="enroll-toggle" onClick={handleEnrollmentToggle}>
            {enrollmentOpen ? 'Hide SMS enrollment' : 'New here? Set up SMS verification'}
          </button>
          {enrollmentOpen && (
            <>
              {enrollmentNotice && <p role="status">{enrollmentNotice}</p>}
              {enrollmentChoiceNeeded && (
                <div role="group" aria-label="Account type for SMS enrollment">
                  <button type="button" disabled={enrollmentKind === 'manager'} onClick={() => setEnrollmentKind('manager')}>Manager account</button>
                  <button type="button" disabled={enrollmentKind === 'recorder'} onClick={() => setEnrollmentKind('recorder')}>Recorder account</button>
                </div>
              )}
              <SmsEnrollmentForm
                key={`${enrollmentKind}:${enrollmentPrefillEmail}:${enrollmentPrimary ? 'primary' : 'secondary'}`}
                kind={enrollmentKind}
                sessionMode={enrollmentPrimary ? 'primary' : 'secondary'}
                primaryEmail={enrollmentPrefillEmail}
                initialEmail={enrollmentPrefillEmail}
                initialPassword={enrollmentPrefillPassword}
                heading={enrollmentKind === 'manager' ? 'Manager SMS enrollment' : 'Recorder SMS enrollment'}
                onDone={async () => {
                  if (!enrollmentPrimary) {
                    setEnrollmentNotice('');
                    return;
                  }
                  // #139: enrollment just completed on the primary
                  // session — establish it directly. If the provider's
                  // token still needs the daily SMS, establishment has
                  // already sent that code; land on the daily prompt
                  // with zero manual re-entry.
                  try {
                    const establishedUser = await establishSessionAfterPrimaryEnrollment();
                    setEnrollmentOpen(false);
                    setEnrollmentPrimary(false);
                    setEnrollmentNotice('');
                    setAuthError('');
                    setPassword('');
                    setSmsRequired(false);
                    setSmsCode('');
                    setUser(establishedUser);
                  } catch (error) {
                    if (error instanceof SmsSecondFactorRequired) {
                      setEnrollmentOpen(false);
                      setEnrollmentPrimary(false);
                      setSmsRequired(true);
                      setSmsPhone(error.phoneNumber);
                      setSmsCode('');
                      setEnrollmentNotice('SMS enrollment complete. Enter the daily SMS code we just sent to finish signing in.');
                    } else {
                      setEnrollmentNotice(error instanceof Error ? error.message : 'Enrollment finished, but signing in could not be completed.');
                    }
                  }
                }}
              />
            </>
          )}        </main>
      )}
    </>
  );
}

// /prototypes (issue #147) is a standalone fake-data surface: no auth
// observer, no session wiring, and no link from production navigation.
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isPrototypePath(window.location.pathname) ? <GraphPrototypes /> : <App />}
  </React.StrictMode>,
);
