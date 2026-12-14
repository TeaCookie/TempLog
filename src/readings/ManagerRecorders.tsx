import React from 'react';
import {
  beginRecorderSmsEnrollment,
  completeRecorderSmsEnrollment,
  getApiToken,
  sendRecorderSmsEnrollment,
} from '../auth';

/**
 * Manager "Recorders" page: create or resume a recorder account (with SMS
 * MFA enrollment), disable and reset a recorder account, and set the daily
 * recorder assignment that drives hourly push reminders. None of this needs
 * the decrypted admin key, but it now lives on its own page instead of the
 * shared dashboard stack.
 */
export function ManagerRecorders() {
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
  const [disableAccountId, setDisableAccountId] = React.useState('');
  const [disableStatus, setDisableStatus] = React.useState('');
  const [disableBusy, setDisableBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void getApiToken().then(async (token) => {
      if (!token || !active) return;
      const response = await fetch('/api/recorders', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok || !active) return;
      const result = await response.json() as { recorders?: Array<{ uid: string; email: string }> };
      if (active) setRecorderOptions(result.recorders ?? []);
    }).catch(() => { /* The assignment select stays empty until a reload succeeds. */ });
    return () => { active = false; };
  }, []);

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

  return (
    <div className="manager-recorders">
      <div id="recorder-mfa-recaptcha" aria-hidden="true" />
      <form className="panel stack-form" aria-label={recorderMode === 'create' ? 'Create recorder account' : 'Resume recorder enrollment'} onSubmit={(event) => void (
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
      <form className="panel stack-form" aria-label="Disable recorder account" onSubmit={(event) => void submitDisableRecorder(event)}>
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
      <form className="panel stack-form" aria-label="Daily recorder assignment" onSubmit={(event) => void submitAssignment(event, false)}>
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
        <div className="button-row">
          <button type="submit" disabled={assignmentBusy}>Assign recorder</button>
          <button type="button" disabled={assignmentBusy} onClick={(event) => void submitAssignment(event, true)}>Clear assignment</button>
        </div>
      </form>
    </div>
  );
}
