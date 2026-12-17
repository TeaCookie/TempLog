import React from 'react';
import {
  beginRecorderSmsEnrollment,
  completeRecorderSmsEnrollment,
  getApiToken,
  sendRecorderSmsEnrollment,
} from '../auth';
import {
  addDays,
  assignmentCellKey,
  formatGridDate,
  groupSelectedCellsByDate,
  weekDates,
  weekStartForDate,
} from './assignment-grid';
import { selectionRectangle, shouldStartCellDrag, type CellCoordinate } from './manager-readings-table';
import { PhoneNumberInput } from '../phone-number-input';
import { toE164PhoneNumber, usPhoneValidationError } from '../phone-number';

/**
 * Manager "Recorders" page: create or resume a recorder account (with SMS
 * MFA enrollment), disable and reset a recorder account, and set the
 * weekly per-hour recorder assignments that drive hourly push reminders
 * (#120). None of this needs the decrypted admin key, but it now lives on
 * its own page instead of the shared dashboard stack.
 */

type WeekDayAssignment = { hours: Record<string, string | null>; version: number };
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
  const [assignmentRecorderUid, setAssignmentRecorderUid] = React.useState('');
  const [weekStart, setWeekStart] = React.useState(() => weekStartForDate(new Date().toISOString().slice(0, 10)));
  const [weekAssignments, setWeekAssignments] = React.useState<Record<string, WeekDayAssignment>>({});
  const [assignmentTimeZone, setAssignmentTimeZone] = React.useState('');
  const [assignmentSelection, setAssignmentSelection] = React.useState<Set<string>>(new Set());
  const [assignmentStatus, setAssignmentStatus] = React.useState('');
  const [assignmentBusy, setAssignmentBusy] = React.useState(false);
  const [assignmentLoading, setAssignmentLoading] = React.useState(true);
  const assignmentGesture = React.useRef<{ pointerId: number; start: CellCoordinate; x: number; y: number; dragging: boolean; additive: boolean } | null>(null);
  const recorderEmailByUid = React.useMemo(
    () => new Map(recorderOptions.map(recorder => [recorder.uid, recorder.email])),
    [recorderOptions],
  );
  const days = React.useMemo(() => weekDates(weekStart), [weekStart]);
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
    const phoneError = usPhoneValidationError(recorderPhone);
    if (phoneError) { setRecorderStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(recorderPhone)!;
    setRecorderStatus('');
    setRecorderBusy(true);
    let recorderCreated = false;
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/recorders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: recorderEmail, password: recorderPassword, phoneNumber: e164Phone }),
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
      const step = await beginRecorderSmsEnrollment(recorderEmail, recorderPassword, e164Phone);
      setRecorderEnrollmentStep(step === 'email-verification-required' ? 'email' : 'sms');
      setRecorderStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${recorderEmail}, then return here and continue SMS setup.`
        : `SMS verification code sent to ${e164Phone}. Verify it to finish setting up this recorder.`);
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

  async function loadAssignments(start: string) {
    const token = await getApiToken();
    if (!token) throw new Error('Your sign-in has expired');
    const dates = weekDates(start);
    const results = await Promise.all(dates.map(async (date) => {
      const response = await fetch(`/api/push/assignments?date=${date}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json() as {
        error?: string; timezone?: string;
        hours?: Record<string, string | null>; version?: number;
      };
      if (!response.ok) throw new Error(result.error ?? 'Could not load the weekly assignments');
      return { date, result };
    }));
    const loaded: Record<string, WeekDayAssignment> = {};
    for (const { date, result } of results) {
      loaded[date] = { hours: result.hours ?? {}, version: result.version ?? 0 };
    }
    setWeekAssignments(loaded);
    setAssignmentTimeZone(results[0]?.result.timezone ?? '');
  }

  React.useEffect(() => {
    let active = true;
    setAssignmentSelection(new Set());
    setAssignmentLoading(true);
    void loadAssignments(weekStart).then(() => {
      if (active) setAssignmentLoading(false);
    }).catch((error: unknown) => {
      if (!active) return;
      setAssignmentLoading(false);
      setAssignmentStatus(error instanceof Error ? error.message : 'Could not load the weekly assignments');
    });
    return () => { active = false; };
    // loadAssignments reads only token + the week start passed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekStart]);

  // Selection mirrors the manager readings table (#117): click selects,
  // Ctrl/Cmd-click adds, drag selects a rectangle after a small threshold.
  function assignmentCoordinateAt(clientX: number, clientY: number): CellCoordinate | null {
    const target = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-assignment-row][data-assignment-column]');
    if (!target) return null;
    const row = Number(target.dataset.assignmentRow);
    const column = Number(target.dataset.assignmentColumn);
    return Number.isInteger(row) && Number.isInteger(column) ? { row, column } : null;
  }

  function selectAssignmentRectangle(start: CellCoordinate, end: CellCoordinate) {
    const next = new Set<string>();
    for (const { row, column } of selectionRectangle(start, end)) {
      const date = days[column];
      if (date) next.add(assignmentCellKey(date, row));
    }
    setAssignmentSelection(next);
  }

  function onAssignmentPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-assignment-row][data-assignment-column]');
    if (!target) return;
    const row = Number(target.dataset.assignmentRow);
    const column = Number(target.dataset.assignmentColumn);
    if (!Number.isInteger(row) || !Number.isInteger(column)) return;
    assignmentGesture.current = {
      pointerId: event.pointerId,
      start: { row, column },
      x: event.clientX,
      y: event.clientY,
      dragging: false,
      additive: event.ctrlKey || event.metaKey,
    };
    if (event.pointerType === 'mouse') {
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
    }
  }

  function onAssignmentPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const current = assignmentGesture.current;
    if (!current || current.pointerId !== event.pointerId || event.pointerType !== 'mouse') return;
    if (!current.dragging && !shouldStartCellDrag(current.x, current.y, event.clientX, event.clientY)) return;
    current.dragging = true;
    const end = assignmentCoordinateAt(event.clientX, event.clientY);
    if (end) selectAssignmentRectangle(current.start, end);
  }

  function onAssignmentPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const current = assignmentGesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const end = assignmentCoordinateAt(event.clientX, event.clientY);
    if (!current.dragging && end) {
      const date = days[end.column];
      if (date) {
        const key = assignmentCellKey(date, end.row);
        const next = current.additive ? new Set(assignmentSelection) : new Set<string>();
        if (current.additive && next.has(key)) next.delete(key);
        else next.add(key);
        setAssignmentSelection(next);
      }
    } else if (end) {
      selectAssignmentRectangle(current.start, end);
    }
    assignmentGesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  async function applyToSelectedCells(recorderUid: string | null) {
    const grouped = groupSelectedCellsByDate(assignmentSelection);
    const cellCount = [...grouped.values()].reduce((total, hours) => total + hours.length, 0);
    if (!cellCount) {
      setAssignmentStatus('Select at least one hour cell first.');
      return;
    }
    if (recorderUid !== null && !recorderUid) {
      setAssignmentStatus('Choose a recorder first.');
      return;
    }
    setAssignmentStatus('');
    setAssignmentBusy(true);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      for (const [date, hours] of grouped) {
        const response = await fetch('/api/push/assignments', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date,
            hours,
            recorderUid,
            expectedVersion: weekAssignments[date]?.version ?? 0,
          }),
        });
        const result = await response.json() as { error?: string };
        if (response.status === 409) {
          throw new Error('Those assignments changed since this week was loaded, so that date was not overwritten. The week was reloaded; select the cells again.');
        }
        if (!response.ok) throw new Error(result.error ?? 'Could not save the assignments');
      }
      setAssignmentSelection(new Set());
      await loadAssignments(weekStart);
      setAssignmentStatus(recorderUid === null
        ? `Unassigned ${cellCount} selected hour${cellCount === 1 ? '' : 's'}. Those hours get no recorder reminder.`
        : `Assigned ${cellCount} selected hour${cellCount === 1 ? '' : 's'} to ${recorderEmailByUid.get(recorderUid) ?? 'the recorder'}. They get each hour's reminder and one follow-up while signed in.`);
    } catch (error) {
      setAssignmentStatus(error instanceof Error ? error.message : 'Could not save the assignments');
      await loadAssignments(weekStart).catch(() => undefined);
    } finally {
      setAssignmentBusy(false);
    }
  }

  async function submitResumeRecorderEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const phoneError = usPhoneValidationError(recorderPhone);
    if (phoneError) { setRecorderStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(recorderPhone)!;
    setRecorderStatus('');
    setRecorderBusy(true);
    setRecorderEnrollmentPending(true);
    setRecorderEnrollmentStep('email');
    try {
      const step = await beginRecorderSmsEnrollment(recorderEmail, recorderPassword, e164Phone);
      setRecorderEnrollmentStep(step === 'email-verification-required' ? 'email' : 'sms');
      setRecorderStatus(step === 'email-verification-required'
        ? `Verify the email sent to ${recorderEmail}, then continue SMS setup.`
        : `SMS verification code sent to ${e164Phone}. Verify it to finish setting up this recorder.`);
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Could not resume recorder enrollment.');
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitResendRecorderSms() {
    const phoneError = usPhoneValidationError(recorderPhone);
    if (phoneError) { setRecorderStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(recorderPhone)!;
    setRecorderStatus('');
    setRecorderBusy(true);
    try {
      await sendRecorderSmsEnrollment(e164Phone);
      setRecorderEnrollmentStep('sms');
      setRecorderEnrollmentCode('');
      setRecorderStatus(`A new SMS verification code was sent to ${e164Phone}.`);
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Could not send another SMS verification code.');
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitContinueRecorderEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const phoneError = usPhoneValidationError(recorderPhone);
    if (phoneError) { setRecorderStatus(phoneError); return; }
    const e164Phone = toE164PhoneNumber(recorderPhone)!;
    setRecorderStatus('');
    setRecorderBusy(true);
    try {
      await sendRecorderSmsEnrollment(e164Phone);
      setRecorderEnrollmentStep('sms');
      setRecorderEnrollmentCode('');
      setRecorderStatus(`SMS verification code sent to ${e164Phone}. Verify it to finish setting up this recorder.`);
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
              Phone number
              <PhoneNumberInput value={recorderPhone} onChange={setRecorderPhone} required />
            </label>
          </>
        ) : recorderEnrollmentStep === 'email' ? (
          <p>Verify the email sent to {recorderEmail}, if needed, then continue. If SMS setup previously failed, continuing retries the SMS request without creating another account.</p>
        ) : (
          <label>
            SMS verification code sent to {toE164PhoneNumber(recorderPhone) ?? recorderPhone}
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
      <section
        className="panel stack-form"
        aria-label="Weekly recorder assignment"
        onKeyDown={(event) => { if (event.key === 'Escape') setAssignmentSelection(new Set()); }}
      >
        <h3>Weekly recorder assignment</h3>
        <p>
          Each hour belongs to the recorder shown in its cell. That recorder gets the
          hour&apos;s push and one follow-up 15 minutes later, until sign-out. An hour with
          no recorder, or one already uploaded, gets no reminder.
          {assignmentTimeZone ? ` Hours are ${assignmentTimeZone} store time.` : ''}
        </p>
        <div className="assignment-grid-controls">
          <button type="button" onClick={() => setWeekStart(addDays(weekStart, -7))}>‹ Previous week</button>
          <span>{formatGridDate(weekStart)} – {formatGridDate(addDays(weekStart, 6))} {addDays(weekStart, 6).slice(0, 4)}</span>
          <button type="button" onClick={() => setWeekStart(addDays(weekStart, 7))}>Next week ›</button>
          <button type="button" onClick={() => setWeekStart(weekStartForDate(new Date().toISOString().slice(0, 10)))}>This week</button>
        </div>
        <label>
          Recorder
          <select value={assignmentRecorderUid} onChange={(event) => setAssignmentRecorderUid(event.target.value)}>
            <option value="" disabled>Choose a recorder</option>
            {recorderOptions.map((recorder) => (
              <option key={recorder.uid} value={recorder.uid}>{recorder.email}</option>
            ))}
          </select>
        </label>
        <div className="assignment-grid-toolbar" role="toolbar" aria-label="Selected cell actions">
          <span aria-live="polite">{assignmentSelection.size ? `${assignmentSelection.size} hour${assignmentSelection.size === 1 ? '' : 's'} selected` : 'No hours selected'}</span>
          <button type="button" disabled={assignmentBusy || !assignmentSelection.size} onClick={() => void applyToSelectedCells(assignmentRecorderUid)}>Assign to selected cells</button>
          <button type="button" disabled={assignmentBusy || !assignmentSelection.size} onClick={() => void applyToSelectedCells(null)}>Unassign selected cells</button>
          <button type="button" disabled={!assignmentSelection.size} onClick={() => setAssignmentSelection(new Set())}>Clear</button>
        </div>
        <p className="manager-grid-hint">Click to select · Ctrl/Cmd-click to add · Drag to select a rectangle</p>
        {assignmentStatus && <p role="status">{assignmentStatus}</p>}
        {assignmentLoading ? <p>Loading assignments…</p> : (
          <div
            className="manager-grid-scroll assignment-grid-scroll"
            tabIndex={0}
            onPointerDown={onAssignmentPointerDown}
            onPointerMove={onAssignmentPointerMove}
            onPointerUp={onAssignmentPointerUp}
            onPointerCancel={() => { assignmentGesture.current = null; }}
          >
            <table className="manager-grid-table assignment-grid-table">
              <thead>
                <tr>
                  <th scope="col" className="manager-grid-corner">Hour</th>
                  {days.map((date, column) => (
                    <th scope="col" key={date}>
                      <span>{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][column]} {formatGridDate(date)}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...Array(24).keys()].map(hour => (
                  <tr key={hour}>
                    <th scope="row">{`${String(hour).padStart(2, '0')}:00`}</th>
                    {days.map((date, column) => {
                      const recorderUid = weekAssignments[date]?.hours[String(hour)] ?? null;
                      const key = assignmentCellKey(date, hour);
                      const isSelected = assignmentSelection.has(key);
                      const label = recorderUid ? (recorderEmailByUid.get(recorderUid) ?? recorderUid) : 'Unassigned';
                      return (
                        <td key={date}>
                          <button
                            type="button"
                            className={['manager-grid-cell', isSelected ? 'is-selected' : ''].filter(Boolean).join(' ')}
                            data-assignment-row={hour}
                            data-assignment-column={column}
                            aria-pressed={isSelected}
                            aria-label={`${formatGridDate(date)}, ${String(hour).padStart(2, '0')}:00, ${label}`}
                            title={label}
                            onClick={(event) => {
                              if (event.detail !== 0) return;
                              const next = event.ctrlKey || event.metaKey ? new Set(assignmentSelection) : new Set<string>();
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              setAssignmentSelection(next);
                            }}
                          >
                            {recorderUid ? label : '—'}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
