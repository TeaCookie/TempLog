import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminKeySetup } from './readings/AdminKeySetup';
import { ManagerDashboard } from './readings/ManagerDashboard';
import { beginManagerSmsEnrollment, completeManagerSmsEnrollment, observeUser, sendManagerSmsEnrollment, signIn, signOutUser, SmsEnrollmentRequired, SmsSecondFactorRequired, type SignedInUser } from './auth';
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

  async function submitSignOut() {
    await signOutUser();
    setUser(null);
  }

  async function submitBeginManagerEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    setManagerEnrollStep('email');
    try {
      const step = await beginManagerSmsEnrollment(managerEnrollEmail, managerEnrollPassword, managerEnrollPhone);
      setManagerEnrollStep(step === 'email-verification-required' ? 'email' : 'sms');
      setManagerEnrollStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${managerEnrollEmail}, then return here and continue SMS setup.`
        : `SMS verification code sent to ${managerEnrollPhone}. Verify it to finish manager SMS enrollment.`);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'Could not start manager SMS enrollment.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  async function submitContinueManagerEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    try {
      await sendManagerSmsEnrollment(managerEnrollPhone);
      setManagerEnrollStep('sms');
      setManagerEnrollCode('');
      setManagerEnrollStatus(`SMS verification code sent to ${managerEnrollPhone}. Verify it to finish manager SMS enrollment.`);
    } catch (error) {
      setManagerEnrollStatus(error instanceof Error ? error.message : 'Email verification is still required before SMS enrollment can continue.');
    } finally {
      setManagerEnrollBusy(false);
    }
  }

  async function submitResendManagerSms() {
    setManagerEnrollStatus('');
    setManagerEnrollBusy(true);
    try {
      await sendManagerSmsEnrollment(managerEnrollPhone);
      setManagerEnrollStep('sms');
      setManagerEnrollCode('');
      setManagerEnrollStatus(`A new SMS verification code was sent to ${managerEnrollPhone}.`);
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
                    Phone number (E.164)
                    <input autoComplete="tel" type="tel" placeholder="+14155550123" value={managerEnrollPhone} onChange={(event) => setManagerEnrollPhone(event.target.value)} required />
                  </label>
                </>
              ) : managerEnrollStep === 'email' ? (
                <p>Verify the email sent to {managerEnrollEmail}, if needed, then continue. If SMS setup previously failed, continuing retries the SMS request without creating another account.</p>
              ) : (
                <label>
                  SMS verification code sent to {managerEnrollPhone}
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
