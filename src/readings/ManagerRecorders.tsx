import React from 'react';
import { getApiToken } from '../auth';
import { SmsEnrollmentForm } from '../SmsEnrollmentForm';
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
 * MFA enrollment), manage every account from the #144 account table
 * (reversible disable/re-enable, permanent delete with typed
 * confirmation, and the owner-only manager Reset key), and set the
 * weekly per-hour recorder assignments that drive hourly push reminders
 * (#120). None of this needs the decrypted admin key, but it now lives on
 * its own page instead of the shared dashboard stack.
 */

type AccountSummary = {
  uid: string;
  email: string;
  role: 'manager' | 'recorder';
  isOwner: boolean;
  active: boolean;
  status: string;
};

function displayRole(account: AccountSummary): string {
  return account.isOwner ? 'owner' : account.role;
}

type WeekDayAssignment = { hours: Record<string, string | null>; version: number };
export function ManagerRecorders(props: { onManagerDirectoryChanged?: () => Promise<void> | void } = {}) {
  const [recorderEmail, setRecorderEmail] = React.useState('');
  const [recorderPassword, setRecorderPassword] = React.useState('');
  const [recorderPhone, setRecorderPhone] = React.useState('');
  const [recorderStatus, setRecorderStatus] = React.useState('');
  // Shared SmsEnrollmentForm owns the email/SMS steps (#134); this page only
  // hands it the just-created (or resumed) account credentials to start with.
  const [enrollmentAutoStart, setEnrollmentAutoStart] = React.useState<{ email: string; password: string; phone: string } | null>(null);
  const [enrollmentRestartKey, setEnrollmentRestartKey] = React.useState(0);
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
  // Account table (issue #144): every account for managers and above,
  // filterable by display role and Active/Disabled status. The server
  // enforces the action matrix; the menus here only mirror it.
  const [accounts, setAccounts] = React.useState<AccountSummary[]>([]);
  const [accountsLoading, setAccountsLoading] = React.useState(true);
  const [accountsStatus, setAccountsStatus] = React.useState('');
  const [roleFilter, setRoleFilter] = React.useState<'all' | 'owner' | 'manager' | 'recorder'>('all');
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'active' | 'disabled'>('all');
  const [openMenuUid, setOpenMenuUid] = React.useState<string | null>(null);
  const [busyAccountUid, setBusyAccountUid] = React.useState<string | null>(null);
  const [currentUid, setCurrentUid] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<AccountSummary | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = React.useState('');
  // Owner-only manager appointment (#134 follow-up): the designated owner
  // creates manager accounts here; managers never see this form. Detected
  // from /api/auth/me like AdminKeySetup does.
  const [isOwner, setIsOwner] = React.useState(false);
  const [managerEmail, setManagerEmail] = React.useState('');
  const [managerPassword, setManagerPassword] = React.useState('');
  const [managerStatus, setManagerStatus] = React.useState('');
  const [managerBusy, setManagerBusy] = React.useState(false);

  async function loadRecorderOptions(): Promise<void> {
    const token = await getApiToken();
    if (!token) return;
    const response = await fetch('/api/recorders', { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) return;
    const result = await response.json() as { recorders?: Array<{ uid: string; email: string }> };
    setRecorderOptions(result.recorders ?? []);
  }

  async function loadAccounts(): Promise<void> {
    const token = await getApiToken();
    if (!token) { setAccountsLoading(false); return; }
    try {
      const response = await fetch('/api/accounts', { headers: { Authorization: `Bearer ${token}` } });
      const result = await response.json().catch(() => ({})) as { accounts?: AccountSummary[]; error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not load accounts');
      setAccounts(result.accounts ?? []);
    } catch (error) {
      setAccountsStatus(error instanceof Error ? error.message : 'Could not load accounts');
    } finally {
      setAccountsLoading(false);
    }
  }

  // Account actions and account creation change both lists (the table and
  // the active-recorder assignment dropdown), so refresh them together.
  async function loadAccountLists(): Promise<void> {
    await Promise.all([
      loadAccounts(),
      loadRecorderOptions().catch(() => undefined),
    ]);
  }

  React.useEffect(() => {
    void loadRecorderOptions().catch(() => { /* The assignment select stays empty until a reload succeeds. */ });
    void loadAccounts();
    // Loaders read only the current token; mount-only by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    let active = true;
    void getApiToken().then(async (token) => {
      if (!token || !active) return;
      const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok || !active) return;
      const result = await response.json() as { user?: { uid?: string; isOwner?: boolean } };
      if (active) {
        setIsOwner(result.user?.isOwner === true);
        setCurrentUid(result.user?.uid ?? null);
      }
    }).catch(() => { /* Owner form stays hidden until a reload succeeds. */ });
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
        void loadAccountLists();
        return;
      }
      setEnrollmentRestartKey((key) => key + 1);
      setEnrollmentAutoStart({ email: recorderEmail, password: recorderPassword, phone: e164Phone });
      setRecorderStatus('Recorder account created. Finish SMS setup below; the account cannot sign in until SMS enrollment completes.');
      void loadAccountLists();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not create recorder account';
      setRecorderStatus(recorderCreated
        ? `Recorder account setup is incomplete: ${message}. SMS MFA must be enrolled before this account can sign in.`
        : message);
    } finally {
      setRecorderBusy(false);
    }
  }

  async function submitCreateManager(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // No phone field (#137): the manager supplies and proves their own
    // number at SMS enrollment during their first sign-in.
    setManagerStatus('');
    setManagerBusy(true);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/managers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: managerEmail, password: managerPassword }),
      });
      const result = await response.json() as { error?: string; user?: { email: string } };
      if (!response.ok) throw new Error(result.error ?? 'Could not create manager account');
      setManagerStatus(`Manager account created for ${result.user?.email ?? managerEmail}. They finish setup (email verification + SMS) when they sign in.`);
      setManagerEmail('');
      setManagerPassword('');
      void loadAccountLists();
    } catch (error) {
      setManagerStatus(error instanceof Error ? error.message : 'Could not create manager account');
    } finally {
      setManagerBusy(false);
    }
  }

  // Client mirror of the server matrix (issue #144); the server refuses
  // anything the menus hide here.
  function canActOnAccount(account: AccountSummary): boolean {
    if (currentUid !== null && account.uid === currentUid) return false;
    if (account.isOwner) return false;
    if (account.role === 'manager' && !isOwner) return false;
    return true;
  }

  function canResetKey(account: AccountSummary): boolean {
    return isOwner && account.role === 'manager' && !account.isOwner
      && (currentUid === null || account.uid !== currentUid);
  }

  async function copyAccountUid(uid: string) {
    try {
      await navigator.clipboard.writeText(uid);
      setAccountsStatus('Account ID copied.');
    } catch {
      setAccountsStatus(`Account ID: ${uid}`);
    }
  }

  async function actOnAccount(account: AccountSummary, action: 'disable' | 'enable' | 'reset-key') {
    const label = displayRole(account);
    if (action === 'disable' && !window.confirm(`Disable the ${label} account ${account.email}? Sign-in is blocked and sessions end, but the password and phone enrollment are preserved, so you can re-enable it later. A manager's encryption key is not affected.`)) return;
    if (action === 'enable' && !window.confirm(`Re-enable the ${label} account ${account.email}? The preserved password and phone enrollment work again immediately.`)) return;
    if (action === 'reset-key' && !window.confirm(`Reset the encryption key for manager ${account.email}? Their current key stops being offered to recorders right away. Their login is untouched: at their next unlock they create a fresh key, and retained history rewraps to it automatically on your next unlock. Only do this if they have lost both their passphrase and their printed recovery key.`)) return;
    setAccountsStatus('');
    setOpenMenuUid(null);
    setBusyAccountUid(account.uid);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const path = action === 'reset-key'
        ? `/api/accounts/${encodeURIComponent(account.uid)}/reset-key`
        : `/api/accounts/${encodeURIComponent(account.uid)}/${action}`;
      const response = await fetch(path, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? `Could not ${action} the account`);
      if (action === 'reset-key') {
        // Republish the signed directory without the displaced key if
        // this session holds the owner signing key; otherwise the next
        // owner unlock republishes automatically.
        await props.onManagerDirectoryChanged?.();
        setAccountsStatus(`Encryption key reset requested for ${account.email}. They create a fresh key at their next unlock; retained history rewraps automatically on your next unlock.`);
      } else {
        setAccountsStatus(action === 'disable'
          ? `${account.email} disabled. Sign-in is blocked; credentials and phone enrollment are preserved.`
          : `${account.email} re-enabled.`);
      }
      await loadAccountLists();
    } catch (error) {
      setAccountsStatus(error instanceof Error ? error.message : 'Could not update the account');
    } finally {
      setBusyAccountUid(null);
    }
  }

  async function confirmDeleteAccount() {
    const account = deleteTarget;
    if (!account || deleteConfirmText !== account.email) return;
    setAccountsStatus('');
    setBusyAccountUid(account.uid);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch(`/api/accounts/${encodeURIComponent(account.uid)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmEmail: deleteConfirmText }),
      });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not delete the account');
      setDeleteTarget(null);
      setDeleteConfirmText('');
      setOpenMenuUid(null);
      if (account.role === 'manager') await props.onManagerDirectoryChanged?.();
      setAccountsStatus(`${account.email} deleted permanently. Uploaded sessions are retained for history.`);
      await loadAccountLists();
    } catch (error) {
      setAccountsStatus(error instanceof Error ? error.message : 'Could not delete the account');
    } finally {
      setBusyAccountUid(null);
    }
  }

  const filteredAccounts = accounts.filter((account) => {
    if (roleFilter === 'owner' && !account.isOwner) return false;
    if (roleFilter === 'manager' && (account.role !== 'manager' || account.isOwner)) return false;
    if (roleFilter === 'recorder' && account.role !== 'recorder') return false;
    if (statusFilter === 'active' && !account.active) return false;
    if (statusFilter === 'disabled' && account.active) return false;
    return true;
  });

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
    setEnrollmentRestartKey((key) => key + 1);
    setEnrollmentAutoStart({ email: recorderEmail, password: recorderPassword, phone: e164Phone });
  }

  function handleRecorderEnrollmentDone(message: string) {
    setRecorderStatus(message);
    setRecorderEmail('');
    setRecorderPassword('');
    setRecorderPhone('');
    setEnrollmentAutoStart(null);
    setRecorderMode('create');
  }

  return (
    <div className="manager-recorders">
      {/* The shared SmsEnrollmentForm renders its own reCAPTCHA container. */}
      {enrollmentAutoStart ? (
        <SmsEnrollmentForm
          key={enrollmentRestartKey}
          kind="recorder"
          heading="Set up recorder SMS verification"
          autoStart={enrollmentAutoStart}
          onDone={handleRecorderEnrollmentDone}
        />
      ) : (
      <form className="panel stack-form" aria-label={recorderMode === 'create' ? 'Create recorder account' : 'Resume recorder enrollment'} onSubmit={(event) => void (
        recorderMode === 'create' ? submitCreateRecorder(event) : submitResumeRecorderEnrollment(event)
      )}>
        <h3>{recorderMode === 'create' ? 'Create recorder account' : 'Resume existing recorder setup'}</h3>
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
        {recorderStatus && <p role="status">{recorderStatus}</p>}
        <button type="submit" disabled={recorderBusy}>
          {recorderBusy ? 'Working…' : recorderMode === 'create' ? 'Create recorder' : 'Resume setup and send SMS'}
        </button>
        <button type="button" disabled={recorderBusy} onClick={() => {
          setRecorderMode(recorderMode === 'create' ? 'resume' : 'create');
          setRecorderStatus('');
        }}>
          {recorderMode === 'create' ? 'Already created this recorder? Resume setup' : 'Create a new recorder instead'}
        </button>
      </form>
      )}
      {isOwner && (
        <form className="panel stack-form" aria-label="Create manager account" onSubmit={(event) => void submitCreateManager(event)}>
          <h3>Create manager account</h3>
          <p>Owner only. The new manager finishes email verification and SMS enrollment at their own sign-in; give them the temporary password through a separate trusted channel.</p>
          <label>
            Manager email
            <input autoComplete="email" type="email" value={managerEmail} onChange={(event) => setManagerEmail(event.target.value)} required disabled={managerBusy} />
          </label>
          <label>
            Temporary password
            <input autoComplete="new-password" type="password" minLength={6} value={managerPassword} onChange={(event) => setManagerPassword(event.target.value)} required disabled={managerBusy} />
          </label>
          {managerStatus && <p role="status">{managerStatus}</p>}
          <button type="submit" disabled={managerBusy}>{managerBusy ? 'Working…' : 'Create manager'}</button>
        </form>
      )}
      <section className="panel stack-form" aria-label="Accounts">
        <h3>Accounts</h3>
        <p>
          All TempLog accounts. Managers can manage recorders; only the owner can manage
          managers. Disabling is reversible and preserves credentials; deleting is permanent
          but keeps uploaded sessions for history.
        </p>
        <div className="toolbar-row">
          <label>
            Role
            <select value={roleFilter} onChange={(event) => setRoleFilter(event.target.value as typeof roleFilter)}>
              <option value="all">All roles</option>
              <option value="owner">Owner</option>
              <option value="manager">Managers</option>
              <option value="recorder">Recorders</option>
            </select>
          </label>
          <label>
            Status
            <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}>
              <option value="all">Any status</option>
              <option value="active">Active</option>
              <option value="disabled">Disabled</option>
            </select>
          </label>
          <button type="button" disabled={accountsLoading} onClick={() => void loadAccountLists()}>Refresh</button>
        </div>
        {accountsStatus && <p role="status">{accountsStatus}</p>}
        {accountsLoading ? <p>Loading accounts…</p> : (
          <div className="manager-grid-scroll">
            <table className="manager-grid-table accounts-table">
              <thead>
                <tr>
                  <th scope="col">ID</th>
                  <th scope="col">Email</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredAccounts.length === 0 ? (
                  <tr><td colSpan={5}>No accounts match these filters.</td></tr>
                ) : filteredAccounts.map((account) => {
                  const busy = busyAccountUid === account.uid;
                  const menuOpen = openMenuUid === account.uid;
                  const truncatedUid = account.uid.length > 8 ? `${account.uid.slice(0, 8)}…` : account.uid;
                  return (
                    <tr key={account.uid}>
                      <td>
                        <button
                          type="button"
                          className="account-id-button"
                          title={account.uid}
                          aria-label={`Copy account ID ${account.uid}`}
                          onClick={() => void copyAccountUid(account.uid)}
                        >
                          {truncatedUid}
                        </button>
                      </td>
                      <td>{account.email}</td>
                      <td>{displayRole(account)}</td>
                      <td>{account.active ? 'Active' : 'Disabled'}</td>
                      <td className="account-actions-cell">
                        {canActOnAccount(account) || canResetKey(account) ? (
                          <>
                            <button
                              type="button"
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              aria-label={`Actions for ${account.email}`}
                              disabled={busy}
                              onClick={() => setOpenMenuUid(menuOpen ? null : account.uid)}
                            >
                              ⋯
                            </button>
                            {menuOpen && (
                              <div className="account-menu" role="menu" aria-label={`Actions for ${account.email}`}>
                                {account.active ? (
                                  <button type="button" role="menuitem" disabled={busy} onClick={() => void actOnAccount(account, 'disable')}>Disable</button>
                                ) : (
                                  <button type="button" role="menuitem" disabled={busy} onClick={() => void actOnAccount(account, 'enable')}>Re-enable</button>
                                )}
                                {canResetKey(account) && (
                                  <button type="button" role="menuitem" disabled={busy} onClick={() => void actOnAccount(account, 'reset-key')}>Reset key</button>
                                )}
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="danger-button"
                                  disabled={busy}
                                  onClick={() => { setOpenMenuUid(null); setDeleteTarget(account); setDeleteConfirmText(''); }}
                                >
                                  Delete
                                </button>
                              </div>
                            )}
                          </>
                        ) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {deleteTarget && (
          <div className="stack-form" aria-label={`Confirm deletion of ${deleteTarget.email}`}>
            <p>
              <strong>Delete {deleteTarget.email} permanently?</strong> The account and its
              sign-in are removed for good. Uploaded sessions are kept for history, and a
              deleted manager&apos;s encryption key is retired. This cannot be undone.
            </p>
            <label>
              Type {deleteTarget.email} to confirm deletion
              <input
                autoComplete="off"
                value={deleteConfirmText}
                onChange={(event) => setDeleteConfirmText(event.target.value)}
              />
            </label>
            <div className="toolbar-row">
              <button
                type="button"
                className="danger-button"
                disabled={deleteConfirmText !== deleteTarget.email || busyAccountUid === deleteTarget.uid}
                onClick={() => void confirmDeleteAccount()}
              >
                {busyAccountUid === deleteTarget.uid ? 'Deleting…' : 'Delete account permanently'}
              </button>
              <button type="button" onClick={() => { setDeleteTarget(null); setDeleteConfirmText(''); }}>Cancel</button>
            </div>
          </div>
        )}
      </section>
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
