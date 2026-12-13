import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminKeySetup } from './readings/AdminKeySetup';
import { beginManagerSmsEnrollment, beginRecorderSmsEnrollment, completeManagerSmsEnrollment, completeRecorderSmsEnrollment, getApiToken, sendManagerSmsEnrollment, sendRecorderSmsEnrollment, observeUser, signIn, signOutUser, SmsEnrollmentRequired, SmsSecondFactorRequired, type SignedInUser } from './auth';
import { SecurityActivity } from './security/SecurityActivity';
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
  const [sessionStatus, setSessionStatus] = React.useState('');
  const [recorderEmail, setRecorderEmail] = React.useState('');
  const [recorderPassword, setRecorderPassword] = React.useState('');
  const [recorderPhone, setRecorderPhone] = React.useState('');
  const [recorderStatus, setRecorderStatus] = React.useState('');
  const [recorderEnrollmentPending, setRecorderEnrollmentPending] = React.useState(false);
  const [recorderEnrollmentStep, setRecorderEnrollmentStep] = React.useState<'email' | 'sms' | null>(null);
  const [recorderEnrollmentCode, setRecorderEnrollmentCode] = React.useState('');
  const [recorderMode, setRecorderMode] = React.useState<'create' | 'resume'>('create');
  const [recorderBusy, setRecorderBusy] = React.useState(false);
  const [recorderOptions, setRecorderOptions] = React.useState<Array<{ uid: string; email: string }>>([]);
  const [assignmentDate, setAssignmentDate] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [assignmentRecorderUid, setAssignmentRecorderUid] = React.useState('');
  const [assignmentStatus, setAssignmentStatus] = React.useState('');
  const [assignmentBusy, setAssignmentBusy] = React.useState(false);
  const [managerEnrollmentOpen, setManagerEnrollmentOpen] = React.useState(false);
  const [managerEnrollEmail, setManagerEnrollEmail] = React.useState('');
  const [managerEnrollPassword, setManagerEnrollPassword] = React.useState('');
  const [managerEnrollPhone, setManagerEnrollPhone] = React.useState('');
  const [managerEnrollCode, setManagerEnrollCode] = React.useState('');
  const [managerEnrollStep, setManagerEnrollStep] = React.useState<'email' | 'sms' | null>(null);
  const [managerEnrollStatus, setManagerEnrollStatus] = React.useState('');
  const [managerEnrollBusy, setManagerEnrollBusy] = React.useState(false);
  const [disableAccountId, setDisableAccountId] = React.useState('');
  const [disableStatus, setDisableStatus] = React.useState('');
  const [disableBusy, setDisableBusy] = React.useState(false);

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
    if (user?.role !== 'manager') {
      setSessionStatus('');
      return;
    }
    let active = true;
    void getApiToken().then(async (token) => {
      if (!token) throw new Error('Your sign-in has expired');
      const recordersResponse = await fetch('/api/recorders', { headers: { Authorization: `Bearer ${token}` } });
      if (recordersResponse.ok) {
        const recordersResult = await recordersResponse.json() as { recorders?: Array<{ uid: string; email: string }> };
        if (active) setRecorderOptions(recordersResult.recorders ?? []);
      }
      const response = await fetch('/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Could not load sessions');
      const result = await response.json() as { sessions: unknown[] };
      if (active) setSessionStatus(`${result.sessions.length} sessions`);
    }).catch((error: unknown) => {
      if (active) setSessionStatus(error instanceof Error ? error.message : 'Could not load sessions');
    });
    return () => { active = false; };
  }, [user]);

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
    setSessionStatus('');
    setRecorderEnrollmentPending(false);
    setRecorderEnrollmentStep(null);
    setRecorderEnrollmentCode('');
    setRecorderStatus('');
    setRecorderBusy(false);
    setRecorderMode('create');
  }

  async function submitCreateRecorder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecorderStatus('');
    setRecorderBusy(true);
    let recorderCreated = false;
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/recorders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: recorderEmail, password: recorderPassword, phoneNumber: recorderPhone }),
      });
      const result = await response.json() as {
        error?: string;
        user?: { email: string; uid: string };
        enrollmentRequired?: boolean;
      };
      if (!response.ok) throw new Error(result.error ?? 'Could not create recorder account');
      recorderCreated = true;
      if (!result.enrollmentRequired) {
        setRecorderStatus(`Recorder account created for ${result.user?.email ?? recorderEmail}`);
        setRecorderEmail('');
        setRecorderPassword('');
        setRecorderPhone('');
        return;
      }
      setRecorderEnrollmentPending(true);
      setRecorderEnrollmentStep('email');
      const step = await beginRecorderSmsEnrollment(recorderEmail, recorderPassword, recorderPhone);
      setRecorderEnrollmentStep(step === 'email-verification-required' ? 'email' : 'sms');
      setRecorderStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${recorderEmail}, then return here and continue SMS setup.`
        : `SMS verification code sent to ${recorderPhone}. Verify it to finish setting up this recorder.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not create recorder account';
      setRecorderStatus(recorderCreated
        ? `Recorder account setup is incomplete: ${message}. SMS MFA must be enrolled before this account can sign in.`
        : message);
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitDisableRecorder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDisableStatus('');
    setDisableBusy(true);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const accountId = disableAccountId.trim();
      const response = await fetch(`/api/recorders/${encodeURIComponent(accountId)}/disable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(result.error ?? 'Could not disable recorder account');
      }
      setDisableStatus(`Recorder account ${accountId} disabled: its sessions ended and its password and phone were reset. Its stored uploads can still be bulk-reverted from Admin sessions.`);
      setDisableAccountId('');
    } catch (error) {
      setDisableStatus(error instanceof Error ? error.message : 'Could not disable recorder account');
    } finally {
      setDisableBusy(false);
    }
  }

  async function submitAssignment(event: { preventDefault(): void }, clear: boolean) {
    event.preventDefault();
    setAssignmentStatus('');
    setAssignmentBusy(true);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/push/assignments', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: assignmentDate, recorderUid: clear ? null : assignmentRecorderUid }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not save the daily assignment');
      setAssignmentStatus(clear
        ? `No recorder is assigned for ${assignmentDate}, so no hourly reminders will be sent that day.`
        : `Assigned recorder set for ${assignmentDate}. They get an hourly reminder and one follow-up while signed in.`);
    } catch (error) {
      setAssignmentStatus(error instanceof Error ? error.message : 'Could not save the daily assignment');
    } finally {
      setAssignmentBusy(false);
    }
  }

  async function submitResumeRecorderEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecorderStatus('');
    setRecorderBusy(true);
    setRecorderEnrollmentPending(true);
    setRecorderEnrollmentStep('email');
    try {
      const step = await beginRecorderSmsEnrollment(recorderEmail, recorderPassword, recorderPhone);
      setRecorderEnrollmentStep(step === 'email-verification-required' ? 'email' : 'sms');
      setRecorderStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${recorderEmail}, then continue SMS setup.`
        : `SMS verification code sent to ${recorderPhone}. Verify it to finish setting up this recorder.`);
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Could not resume recorder enrollment.');
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitResendRecorderSms() {
    setRecorderStatus('');
    setRecorderBusy(true);
    try {
      await sendRecorderSmsEnrollment(recorderPhone);
      setRecorderEnrollmentStep('sms');
      setRecorderEnrollmentCode('');
      setRecorderStatus(`A new SMS verification code was sent to ${recorderPhone}.`);
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Could not send another SMS verification code.');
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitContinueRecorderEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecorderStatus('');
    setRecorderBusy(true);
    try {
      await sendRecorderSmsEnrollment(recorderPhone);
      setRecorderEnrollmentStep('sms');
      setRecorderEnrollmentCode('');
      setRecorderStatus(`SMS verification code sent to ${recorderPhone}. Verify it to finish setting up this recorder.`);
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Email verification is still required before SMS enrollment can continue.');
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitVerifyRecorderEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecorderStatus('');
    setRecorderBusy(true);
    try {
      await completeRecorderSmsEnrollment(recorderEnrollmentCode);
      setRecorderStatus(`Recorder account created and SMS MFA enrolled for ${recorderEmail}`);
      setRecorderEmail('');
      setRecorderPassword('');
      setRecorderPhone('');
      setRecorderEnrollmentCode('');
      setRecorderEnrollmentPending(false);
      setRecorderEnrollmentStep(null);
      setRecorderMode('create');
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'SMS enrollment could not be completed. The recorder account is not ready to sign in.');
    } finally {
      setRecorderBusy(false);
    }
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
    <main>
      <h1>TempLog</h1>
      <p>Cooler temperature logging</p>
      <output aria-live="polite">{status}</output>
      {!authReady ? <p>Checking sign-in…</p> : user ? (
        <section aria-label="Signed-in account">
          <p>Signed in as {user.email} ({user.role})</p>
          {user.role === 'manager' ? (
            <section aria-label="Manager dashboard">
              <h2>Admin dashboard</h2>
              <output aria-live="polite">{sessionStatus || 'Loading sessions…'}</output>
              <div id="recorder-mfa-recaptcha" aria-hidden="true" />
              <form aria-label={recorderMode === 'create' ? 'Create recorder account' : 'Resume recorder enrollment'} onSubmit={(event) => void (
                !recorderEnrollmentPending
                  ? recorderMode === 'create' ? submitCreateRecorder(event) : submitResumeRecorderEnrollment(event)
                  : recorderEnrollmentStep === 'email' ? submitContinueRecorderEnrollment(event)
                  : submitVerifyRecorderEnrollment(event)
              )}>
                <h3>{recorderEnrollmentPending ? 'Set up recorder SMS verification' : recorderMode === 'create' ? 'Create recorder account' : 'Resume existing recorder setup'}</h3>
                {!recorderEnrollmentPending ? (
                  <>
                    <label>
                      Recorder email
                      <input autoComplete="email" type="email" value={recorderEmail} onChange={(event) => setRecorderEmail(event.target.value)} required />
                    </label>
                    <label>
                      {recorderMode === 'create' ? 'Temporary password' : 'Recorder password'}
                      <input autoComplete="current-password" type="password" minLength={6} value={recorderPassword} onChange={(event) => setRecorderPassword(event.target.value)} required />
                    </label>
                    <label>
                      Phone number (E.164)
                      <input autoComplete="tel" type="tel" placeholder="+14155550123" value={recorderPhone} onChange={(event) => setRecorderPhone(event.target.value)} required />
                    </label>
                  </>
                ) : recorderEnrollmentStep === 'email' ? (
                  <p>Verify the email sent to {recorderEmail}, if needed, then continue. If SMS setup previously failed, continuing retries the SMS request without creating another account.</p>
                ) : (
                  <label>
                    SMS verification code sent to {recorderPhone}
                    <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={recorderEnrollmentCode} onChange={(event) => setRecorderEnrollmentCode(event.target.value)} required />
                  </label>
                )}
                {recorderStatus && <p role="status">{recorderStatus}</p>}
                <button type="submit" disabled={recorderBusy}>
                  {recorderBusy ? 'Working…' : !recorderEnrollmentPending
                    ? recorderMode === 'create' ? 'Create recorder' : 'Resume setup and send SMS'
                    : recorderEnrollmentStep === 'email' ? 'Continue / retry SMS'
                    : 'Verify SMS and finish setup'}
                </button>
                {recorderEnrollmentPending && recorderEnrollmentStep === 'sms' && (
                  <button type="button" disabled={recorderBusy} onClick={() => void submitResendRecorderSms()}>
                    Send a new SMS code
                  </button>
                )}
                {!recorderEnrollmentPending && (
                  <button type="button" disabled={recorderBusy} onClick={() => {
                    setRecorderMode(recorderMode === 'create' ? 'resume' : 'create');
                    setRecorderStatus('');
                  }}>
                    {recorderMode === 'create' ? 'Already created this recorder? Resume setup' : 'Create a new recorder instead'}
                  </button>
                )}
              </form>
              <form aria-label="Disable recorder account" onSubmit={(event) => void submitDisableRecorder(event)}>
                <h3>Disable and reset recorder account</h3>
                <label>
                  Recorder account ID or email
                  <input autoComplete="off" value={disableAccountId} onChange={(event) => setDisableAccountId(event.target.value)} required />
                </label>
                {disableStatus && <p role="status">{disableStatus}</p>}
                <button type="submit" disabled={disableBusy}>
                  {disableBusy ? 'Disabling…' : 'Disable account, end its sessions, and reset password and phone'}
                </button>
              </form>
              <form aria-label="Daily recorder assignment" onSubmit={(event) => void submitAssignment(event, false)}>
                <h3>Daily recorder assignment</h3>
                <p>The assigned recorder gets a push each hour and one follow-up 15 minutes later, until sign-out. An hour already uploaded gets no reminder, and a day with no assignment gets none.</p>
                <label>
                  Date (UTC)
                  <input type="date" value={assignmentDate} onChange={(event) => setAssignmentDate(event.target.value)} required />
                </label>
                <label>
                  Recorder
                  <select value={assignmentRecorderUid} onChange={(event) => setAssignmentRecorderUid(event.target.value)} required>
                    <option value="" disabled>Choose a recorder</option>
                    {recorderOptions.map((recorder) => (
                      <option key={recorder.uid} value={recorder.uid}>{recorder.email}</option>
                    ))}
                  </select>
                </label>
                {assignmentStatus && <p role="status">{assignmentStatus}</p>}
                <button type="submit" disabled={assignmentBusy}>Assign recorder</button>
                <button type="button" disabled={assignmentBusy} onClick={(event) => void submitAssignment(event, true)}>Clear assignment</button>
              </form>
              <section className="empty-state" aria-label="Temperature log">
                <h3>No readings yet</h3>
                <p>Your temperature log is ready for its first session.</p>
                {currentTime && <time data-testid="api-time" dateTime={currentTime}>API time: {new Date(currentTime).toLocaleString()}</time>}
              </section>
              <AdminKeySetup />
              <SecurityActivity />
              <PushProof />
            </section>
          ) : (
            <>
              <p>Your recorder account cannot open the manager dashboard.</p>
              <ReadingForm requireKeyVerification />
              <PushProof heading="Hourly reminder notifications" showTestPush={false} showBackgroundOptIn={false} />
            </>
          )}
          <button type="button" onClick={() => void submitSignOut()}>Sign out</button>
        </section>
      ) : (
        <>
        <form aria-label="Sign in" onSubmit={(event) => void submitSignIn(event)}>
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
        <button type="button" onClick={() => { setManagerEnrollmentOpen(!managerEnrollmentOpen); setManagerEnrollStatus(''); }}>
          {managerEnrollmentOpen ? 'Hide manager SMS enrollment' : 'New manager? Enroll SMS verification'}
        </button>
        {managerEnrollmentOpen && (
          <form aria-label="Manager SMS enrollment" onSubmit={(event) => void (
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
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
