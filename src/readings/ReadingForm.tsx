import React from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  getPublicKeyFingerprint,
  normalizeFingerprint,
} from './admin-key-crypto';
import { encryptSession } from './session-crypto';

type ReadingField = 'temp' | 'product';
type FocusedCell = { row: number; field: ReadingField };
type CellChange = { state: 'value'; value: number; recordedAt: string } | { state: 'empty'; recordedAt: string };
type RecordedCell =
  | { state: 'value'; value: number; history: CellChange[] }
  | { state: 'empty'; history: CellChange[] };

const ROW_COUNT = 50;
const FIELDS: ReadingField[] = ['temp', 'product'];
let cachedAdminPublicKey: string | undefined;

function changedCell(previous: RecordedCell | undefined, change: CellChange): RecordedCell {
  const history = [...(previous?.history ?? []), change];
  return change.state === 'value' ? { state: 'value', value: change.value, history } : { state: 'empty', history };
}
async function uploadSessionDraft(cells: Array<Partial<Record<ReadingField, RecordedCell>>>, sessionId: string, deviceId: string, hourSlot: string, publicKey: string, token: string): Promise<void> {
  const rows = cells.map((row, index) => ({ number: index + 1, temp: row.temp ?? { state: 'not-recorded', history: [] }, product: row.product ?? { state: 'not-recorded', history: [] } }));
  const envelope = await encryptSession({ version: 1, hourSlot, rows }, publicKey);
  const response = await fetch('/api/sessions/' + sessionId + '/draft', {
    method: 'PUT', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ deviceId, hourSlot, envelope }),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? 'Could not sync encrypted session draft.');
}
type LocalSessionDraft = {
  sessionId: string;
  hourSlot: string;
  cells: Array<Partial<Record<ReadingField, RecordedCell>>>;
};

function currentHourSlot(): string {
  const started = new Date();
  started.setUTCMinutes(0, 0, 0);
  return started.toISOString();
}

function localDraftKey(deviceId: string): string {
  return 'templog.session-draft:' + deviceId;
}

function loadLocalDraft(deviceId: string): LocalSessionDraft | null {
  try {
    const raw = localStorage.getItem(localDraftKey(deviceId));
    if (!raw) return null;
    const draft = JSON.parse(raw) as Partial<LocalSessionDraft>;
    if (typeof draft.sessionId !== 'string' || typeof draft.hourSlot !== 'string' ||
      !Array.isArray(draft.cells) || draft.cells.length !== ROW_COUNT ||
      Number.isNaN(Date.parse(draft.hourSlot))) return null;
    return draft as LocalSessionDraft;
  } catch { return null; }
}

function storeLocalDraft(deviceId: string, draft: LocalSessionDraft): void {
  localStorage.setItem(localDraftKey(deviceId), JSON.stringify(draft));
}

function createDeviceId(): string {
  const key = 'templog.device-id';
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
    const created = crypto.randomUUID(); localStorage.setItem(key, created); return created;
  } catch { return crypto.randomUUID(); }
}
function fieldIndex(field: ReadingField): number {
  return FIELDS.indexOf(field);
}

function cellAt(index: number): FocusedCell {
  const bounded = Math.max(0, Math.min(ROW_COUNT * FIELDS.length - 1, index));
  return { row: Math.floor(bounded / FIELDS.length), field: FIELDS[bounded % FIELDS.length] };
}

type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

export function ReadingForm({ requireKeyVerification = false }: { requireKeyVerification?: boolean }) {
  const [deviceId] = React.useState(createDeviceId);
  const [initialDraft] = React.useState(() => loadLocalDraft(deviceId));
  const [sessionId, setSessionId] = React.useState(() => initialDraft?.sessionId ?? crypto.randomUUID());
  const [hourSlot, setHourSlot] = React.useState(() => initialDraft?.hourSlot ?? currentHourSlot());
  const [cells, setCells] = React.useState<Array<Partial<Record<ReadingField, RecordedCell>>>>(
    () => initialDraft?.cells ?? Array.from({ length: ROW_COUNT }, () => ({})),
  );
  const [finished, setFinished] = React.useState(false);
  const [focused, setFocused] = React.useState<FocusedCell>({ row: 0, field: 'temp' });
  const [value, setValue] = React.useState('');
  const [negative, setNegative] = React.useState(true);
  const [skipProduct, setSkipProduct] = React.useState(false);
  const [status, setStatus] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [adminPublicKey, setAdminPublicKey] = React.useState('');
  const [keyFingerprint, setKeyFingerprint] = React.useState('');
  const [fingerprintEntry, setFingerprintEntry] = React.useState('');
  const [keyTrustStatus, setKeyTrustStatus] = React.useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = React.useState('');

  React.useEffect(() => {
    if (!requireKeyVerification) return;
    let active = true;
    void (async () => {
      try {
        const token = await getApiToken();
        if (!token) throw new Error('Sign-in is required to verify the manager key.');
        const response = await fetch('/api/readings/public-key', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const result = await response.json() as { publicKeyPem?: string; error?: string };
        if (!response.ok || !result.publicKeyPem) {
          throw new Error(result.error ?? 'The manager encryption key is not available.');
        }
        const fingerprint = await getPublicKeyFingerprint(result.publicKeyPem);
        if (!active) return;
        setAdminPublicKey(result.publicKeyPem);
        setKeyFingerprint(fingerprint);
        const pinnedFingerprint = localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        if (pinnedFingerprint) {
          if (normalizeFingerprint(pinnedFingerprint) === normalizeFingerprint(fingerprint)) {
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device has already verified the manager public key.');
          } else {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The downloaded key differs from the key previously trusted on this device. Stop and confirm the new fingerprint with the manager before continuing.');
          }
        } else {
          setKeyTrustStatus('unverified');
          setKeyTrustMessage('Compare this fingerprint with the one shown on the manager dashboard before trusting this device.');
        }
      } catch (error) {
        if (!active) return;
        setKeyTrustStatus('error');
        setKeyTrustMessage(error instanceof Error ? error.message : 'Could not verify the manager public key.');
      }
    })();
    return () => { active = false; };
  }, [requireKeyVerification]);

  function verifyAdminPublicKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = normalizeFingerprint(fingerprintEntry);
    if (entered.length !== 64 || entered !== normalizeFingerprint(keyFingerprint)) {
      setKeyTrustMessage('The fingerprints do not match. Check the value on the manager dashboard and try again.');
      return;
    }
    try {
      localStorage.setItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY, entered);
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('Manager public key verified and saved on this device.');
      setFingerprintEntry('');
    } catch {
      setKeyTrustStatus('error');
      setKeyTrustMessage('This browser could not save the verified fingerprint. Enable site storage before recording.');
    }
  }

  function persistDraft(nextCells: Array<Partial<Record<ReadingField, RecordedCell>>>, nextSessionId = sessionId, nextHourSlot = hourSlot) {
    try { storeLocalDraft(deviceId, { sessionId: nextSessionId, hourSlot: nextHourSlot, cells: nextCells }); }
    catch { setStatus('This browser could not save a local recovery copy. Keep this session open until it is finished.'); }
  }

  function hasRecordedCells(source = cells): boolean {
    return source.some(row => FIELDS.some(field => row[field] !== undefined));
  }

  async function switchToPreviousHour() {
    if (saving || finished || hasRecordedCells()) return;
    const previous = new Date(hourSlot);
    previous.setUTCHours(previous.getUTCHours() - 1);
    const previousSlot = previous.toISOString();
    setSaving(true);
    setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to start a session.');
      const response = await fetch('/api/sessions/mine?deviceId=' + encodeURIComponent(deviceId), {
        headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
      });
      const result = await response.json() as { sessions?: Array<{ hourSlot: string; status: 'draft' | 'final' }>; error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not check this phone’s existing sessions.');
      if (result.sessions?.some(session => new Date(session.hourSlot).toISOString() === previousSlot)) {
        throw new Error('This phone already has a session for the previous hour.');
      }
      const nextId = crypto.randomUUID();
      const emptyCells = Array.from({ length: ROW_COUNT }, () => ({}));
      setSessionId(nextId);
      setHourSlot(previousSlot);
      setCells(emptyCells);
      setValue('');
      persistDraft(emptyCells, nextId, previousSlot);
      setStatus('Session hour changed to ' + new Date(previousSlot).toLocaleString() + '.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not switch the session hour.');
    } finally { setSaving(false); }
  }

  async function finishSession() {
    if (saving || finished || !hasRecordedCells()) return;
    setSaving(true);
    setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to finish this session.');
      const publicKey = await getUploadKey(token);
      const rows = cells.map((row, index) => ({
        number: index + 1,
        temp: row.temp ?? { state: 'not-recorded', history: [] },
        product: row.product ?? { state: 'not-recorded', history: [] },
      }));
      const envelope = await encryptSession({ version: 1, hourSlot, rows }, publicKey);
      const response = await fetch('/api/sessions/' + sessionId + '/finalize', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ deviceId, envelope }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not finish this session.');
      try { localStorage.removeItem(localDraftKey(deviceId)); } catch { /* The server has finalized the session. */ }
      setCells(Array.from({ length: ROW_COUNT }, () => ({})));
      setValue('');
      setFinished(true);
      setStatus('Session finished and removed from this phone. It can no longer be edited.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not finish this session.');
    } finally { setSaving(false); }
  }

  function focusCell(next: FocusedCell) {
    const recorded = cells[next.row][next.field];
    setFocused(next);
    setValue(recorded?.state === 'value' ? String(Math.abs(recorded.value)) : '');
    if (recorded?.state === 'value') setNegative(recorded.value < 0);
    setStatus('');
  }

  function moveFocus(rowDelta: number, fieldDelta: number) {
    const index = focused.row * FIELDS.length + fieldIndex(focused.field);
    focusCell(cellAt(index + rowDelta * FIELDS.length + fieldDelta));
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (saving || finished) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    };
    const movement = moves[event.key];
    if (movement) {
      event.preventDefault();
      moveFocus(...movement);
    }
  }

  function enterDigit(digit: string) {
    setValue((current) => digit === '.' && current.includes('.') ? current : current + digit);
    setStatus('');
  }

  async function getUploadKey(token: string): Promise<string> {
    if (requireKeyVerification) {
      if (keyTrustStatus !== 'trusted' || !adminPublicKey) throw new Error('Verify the manager public key fingerprint before recording.');
      return adminPublicKey;
    }
    if (cachedAdminPublicKey) return cachedAdminPublicKey;
    const response = await fetch('/api/readings/public-key', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    const result = await response.json() as { publicKeyPem?: string; error?: string };
    if (!response.ok || !result.publicKeyPem) throw new Error(result.error ?? 'The manager encryption key is not available.');
    cachedAdminPublicKey = result.publicKeyPem; return result.publicKeyPem;
  }

  async function markProductEmpty() {
    const cell = focused;
    if (cell.field !== 'product') return;
    setSaving(true); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to mark a product empty.');
      const publicKey = await getUploadKey(token);
      const nextCells = cells.map((row, rowIndex) => rowIndex === cell.row
        ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt: new Date().toISOString() }) } : row);
      await uploadSessionDraft(nextCells, sessionId, deviceId, hourSlot, publicKey, token);
      persistDraft(nextCells);
      setCells(nextCells); setValue('');
      if (cell.row < ROW_COUNT - 1) { setFocused({ row: cell.row + 1, field: 'temp' }); setStatus('Product marked empty and session synced. Next row selected.'); }
      else setStatus('Product marked empty and session synced. All 50 rows are complete.');
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save the encrypted session.'); }
    finally { setSaving(false); }
  }

  async function saveReading() {
    const cell = focused, entered = value.trim(), reading = Number(entered) * (negative ? -1 : 1);
    if (!entered || !Number.isFinite(reading)) { setStatus('Enter a valid temperature.'); return; }
    setSaving(true); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to submit a reading.');
      const publicKey = await getUploadKey(token), now = new Date().toISOString();
      let nextCells = cells.map((row, rowIndex) => rowIndex === cell.row
        ? { ...row, [cell.field]: changedCell(row[cell.field], { state: 'value', value: reading, recordedAt: now }) } : row);
      const index = cell.row * FIELDS.length + fieldIndex(cell.field);
      const productCell: FocusedCell = { row: cell.row, field: 'product' };
      if (skipProduct && cell.field === 'temp') {
        nextCells = nextCells.map((row, rowIndex) => rowIndex === cell.row
          ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt: now }) } : row);
      }
      await uploadSessionDraft(nextCells, sessionId, deviceId, hourSlot, publicKey, token);
      persistDraft(nextCells);
      setCells(nextCells); setValue('');
      if (skipProduct && cell.field === 'temp') {
        if (cell.row < ROW_COUNT - 1) { setFocused({ row: cell.row + 1, field: 'temp' }); setStatus('Temperature saved, product marked empty, and session synced. Next row selected.'); }
        else { setFocused(productCell); setStatus('Temperature saved, product marked empty, and session synced. All 50 rows are complete.'); }
      } else if (index < ROW_COUNT * FIELDS.length - 1) { setFocused(cellAt(index + 1)); setStatus('Reading saved and session synced. Next cell selected.'); }
      else setStatus('Reading saved and session synced. All 50 rows are complete.');
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save the encrypted session.'); }
    finally { setSaving(false); }
  }

  return (
    <section className="recorder" aria-labelledby="reading-title" onKeyDown={handleKeyDown}>
      <h2 id="reading-title">{finished ? 'Finished session' : initialDraft ? 'Resume session' : 'Record a session'}</h2>
      <div className="session-toolbar" aria-label="Session controls">
        <p>Hour: <time dateTime={hourSlot}>{new Date(hourSlot).toLocaleString()}</time></p>
        {!finished && (
          <>
            <button type="button" disabled={saving || hasRecordedCells()} onClick={() => void switchToPreviousHour()}>
              Use previous hour
            </button>
            <button type="button" disabled={saving || !hasRecordedCells()} onClick={() => void finishSession()}>
              {saving ? 'Saving…' : 'Finish'}
            </button>
          </>
        )}
        {finished && <p role="status">Read-only · finalized</p>}
      </div>
      {requireKeyVerification && (
        <section className="key-verification" aria-label="Admin public key verification">
          <h3>Verify manager encryption key</h3>
          {keyFingerprint && (
            <>
              <p>Compare this SHA-256 fingerprint with the value shown on the manager dashboard. Only continue when every character matches.</p>
              <code aria-label="Downloaded admin public key fingerprint">{keyFingerprint}</code>
            </>
          )}
          {keyTrustStatus === 'changed' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'error' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'trusted' ? (
            <p role="status">{keyTrustMessage}</p>
          ) : keyTrustStatus !== 'error' && keyFingerprint ? (
            <form onSubmit={verifyAdminPublicKey}>
              <label htmlFor="admin-public-key-fingerprint">Fingerprint shown on manager dashboard</label>
              <input id="admin-public-key-fingerprint" autoComplete="off" spellCheck={false}
                value={fingerprintEntry} onChange={(event) => setFingerprintEntry(event.target.value)} required />
              <button type="submit">{keyTrustStatus === 'changed' ? 'Verify changed key' : 'Verify fingerprint'}</button>
              {keyTrustStatus === 'unverified' && keyTrustMessage && <p role="status">{keyTrustMessage}</p>}
            </form>
          ) : keyTrustStatus === 'loading' ? (
            <p role="status">Loading manager public key…</p>
          ) : null}
        </section>
      )}
      <div className="recorder-table-wrap">
        <table className="recorder-table" aria-label="50 numbered temperature rows">
          <thead>
            <tr><th scope="col">#</th><th scope="col">Temp</th><th scope="col">Product</th></tr>
          </thead>
          <tbody>
            {cells.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th scope="row">{rowIndex + 1}</th>
                {FIELDS.map((field) => {
                  const selected = focused.row === rowIndex && focused.field === field;
                  const recorded = row[field];
                  return (
                    <td key={field}>
                      <button
                        type="button"
                        disabled={saving || finished}
                        className={'recorder-cell' + (selected ? ' is-focused' : '')}
                        aria-label={'Row ' + (rowIndex + 1) + ' ' + (field === 'temp' ? 'temperature' : 'product') + (recorded?.state === 'value' ? ': ' + recorded.value + ' degrees' : recorded?.state === 'empty' ? ': empty' : ': not recorded')}
                        aria-pressed={selected}
                        onClick={() => focusCell({ row: rowIndex, field })}
                      >
                        {recorded?.state === 'value' ? recorded.value.toFixed(1) + '°' : recorded?.state === 'empty' ? 'Empty' : '—'}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="recorder-controls" aria-label="Reading controls">
        <p className="focused-cell">{'Row ' + (focused.row + 1) + ' · ' + (focused.field === 'temp' ? 'Temp' : 'Product')}</p>
        <output className="numpad-display" aria-label="Temperature entry">{value || '0.0'}</output>
        <button type="button" className="sign-toggle" disabled={saving || finished} aria-pressed={negative} onClick={() => setNegative((current) => !current)}>
          {'Negative: ' + (negative ? 'On' : 'Off')}
        </button>
        <button type="button" className="sign-toggle" disabled={saving || finished} aria-pressed={skipProduct} onClick={() => setSkipProduct((current) => !current)}>
          {'Skip product: ' + (skipProduct ? 'On' : 'Off')}
        </button>
        <div className="numpad" aria-label="Number pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((key) => (
            <button key={key} type="button" disabled={saving || finished} aria-label={key === '⌫' ? 'Backspace' : key}
              onClick={() => key === '⌫' ? setValue((current) => current.slice(0, -1)) : enterDigit(key)}>
              {key}
            </button>
          ))}
        </div>
        <div className="recorder-actions">
          {skipProduct && focused.field === 'product' && (
            <button type="button" disabled={saving || finished || (requireKeyVerification && keyTrustStatus !== 'trusted')}
              onClick={() => void markProductEmpty()}>Mark empty & next</button>
          )}
          <button type="button" disabled={saving || finished} onClick={() => moveFocus(0, -1)} aria-label="Previous cell">←</button>
          <button type="button" disabled={saving || finished} onClick={() => moveFocus(-1, 0)} aria-label="Previous row">↑</button>
          <button type="button" disabled={saving || finished} onClick={() => moveFocus(1, 0)} aria-label="Next row">↓</button>
          <button type="button" disabled={saving || finished} onClick={() => moveFocus(0, 1)} aria-label="Next cell">→</button>
          <button type="button" disabled={saving || finished} onClick={() => setValue('')}>Clear</button>
          <button type="button" disabled={saving || finished || (requireKeyVerification && keyTrustStatus !== 'trusted')}
            onClick={() => void saveReading()}>{saving ? 'Saving…' : 'Save & next'}</button>
        </div>
        <p role="status">{status}</p>
      </div>
    </section>
  );
}
