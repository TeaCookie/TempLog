import React from 'react';
import { getApiToken } from '../auth';
import {
  BACKFILL_ROW_COUNT,
  buildBackfillPayload,
  hourSlotHasSession,
  parseBackfillCellInput,
  validateBackfillHourSlot,
  type BackfillCellInput,
  type BackfillRowInput,
} from './backfill';
import { formatLocalDateTime, localDayHourSlots, localDayKey } from './day-graph';
import { encryptSession, type SessionKeyRecipient } from './session-crypto';

/**
 * Manager backfill form (#145): enter one wholly missed past hour from
 * paper. Mirrors the recorder hourly grid (50 rows, temp + product,
 * value / empty / not-recorded per cell). The payload is built by
 * backfill.ts (every cell at the exact hour-slot start, with provenance)
 * and encrypted here to the manager directory keys; the server owns
 * eligibility and race safety. Hours that already have a session are
 * shown and refused; existing sessions are never modified.
 */
type GridCell = { text: string; empty: boolean };
type GridRow = { temp: GridCell; product: GridCell };

function emptyGrid(): GridRow[] {
  return Array.from({ length: BACKFILL_ROW_COUNT }, () => ({
    temp: { text: '', empty: false },
    product: { text: '', empty: false },
  }));
}

function cellInput(cell: GridCell, rowNumber: number, field: string): BackfillCellInput {
  if (cell.empty) return { kind: 'empty' };
  const parsed = parseBackfillCellInput(cell.text);
  if (parsed === 'invalid') {
    throw new Error(`Row ${rowNumber} ${field}: enter a valid temperature or leave it blank.`);
  }
  return parsed === null ? { kind: 'not-recorded' } : { kind: 'value', value: parsed };
}

export function ManagerBackfillForm({ existingHourSlots, onSubmitted }: {
  existingHourSlots: readonly string[];
  onSubmitted: () => void;
}) {
  const [day, setDay] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [hourSlotSel, setHourSlotSel] = React.useState('');
  const [grid, setGrid] = React.useState<GridRow[]>(emptyGrid);
  const [recorderUid, setRecorderUid] = React.useState('');
  const [recorders, setRecorders] = React.useState<Array<{ uid: string; email: string }>>([]);
  const [note, setNote] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const token = await getApiToken();
        if (!token || !active) return;
        const response = await fetch('/api/recorders', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const result = await response.json() as { recorders?: Array<{ uid: string; email: string }> };
        if (active && response.ok && Array.isArray(result.recorders)) setRecorders(result.recorders);
      } catch { /* The recorder dropdown is optional; backfill works without it. */ }
    })();
    return () => { active = false; };
  }, []);

  const hourOptions = React.useMemo(() => {
    const existing = new Set(existingHourSlots.map(slot => {
      const ms = Date.parse(slot);
      return Number.isNaN(ms) ? slot : new Date(Math.floor(ms / 3_600_000) * 3_600_000).toISOString();
    }));
    return localDayHourSlots(day).map(slot => ({
      hourSlot: slot,
      label: formatLocalDateTime(Date.parse(slot)).slice(11),
      hasSession: existing.has(slot),
    }));
  }, [day, existingHourSlots]);
  const hourSlot = hourOptions.some(option => option.hourSlot === hourSlotSel)
    ? hourSlotSel
    : (hourOptions[10]?.hourSlot ?? hourOptions.find(option => !option.hasSession)?.hourSlot ?? '');
  const slotValidation = hourSlot ? validateBackfillHourSlot(hourSlot) : null;
  const slotHasSession = hourSlot ? hourSlotHasSession(existingHourSlots, hourSlot) : false;
  const blockedReason = slotHasSession
    ? 'This hour already has a session, so it cannot be backfilled. Half-entered hours stay untouched.'
    : slotValidation && !slotValidation.ok
      ? slotValidation.message
      : '';

  function updateCell(rowIndex: number, field: 'temp' | 'product', patch: Partial<GridCell>) {
    setGrid(previous => previous.map((row, index) => index === rowIndex
      ? { ...row, [field]: { ...row[field], ...patch } }
      : row));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStatus('');
    if (blockedReason) { setStatus(blockedReason); return; }
    if (!slotValidation?.ok) return;
    setBusy(true);
    try {
      const rows: BackfillRowInput[] = grid.map((row, index) => ({
        temp: cellInput(row.temp, index + 1, 'temp'),
        product: cellInput(row.product, index + 1, 'product'),
      }));
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const meResponse = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const me = await meResponse.json() as { user?: { uid?: string }; error?: string };
      if (!meResponse.ok || !me.user?.uid) throw new Error(me.error ?? 'Could not confirm the entering manager.');
      const keysResponse = await fetch('/api/readings/public-key', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const keys = await keysResponse.json() as {
        managers?: Array<{ managerIdentityId?: unknown; publicKeyPem?: unknown; keyId?: unknown }>;
        error?: string;
      };
      if (!keysResponse.ok || !Array.isArray(keys.managers)) {
        throw new Error(keys.error ?? 'The manager encryption keys are not available.');
      }
      const recipients: SessionKeyRecipient[] = keys.managers.flatMap(manager =>
        typeof manager.managerIdentityId === 'string' && typeof manager.publicKeyPem === 'string'
          ? [{
              managerIdentityId: manager.managerIdentityId,
              publicKeyPem: manager.publicKeyPem,
              keyId: typeof manager.keyId === 'string' ? manager.keyId : undefined,
            }]
          : []);
      if (!recipients.length) throw new Error('The downloaded manager key list is invalid.');
      const payload = buildBackfillPayload({
        hourSlot: slotValidation.hourSlot,
        rows,
        enteredByManagerUid: me.user.uid,
        entryTime: new Date().toISOString(),
        ...(recorderUid ? { enteredForRecorderUid: recorderUid } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      const envelope = await encryptSession(payload, recipients);
      const response = await fetch('/api/sessions/backfill', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hourSlot: slotValidation.hourSlot,
          snapshotVersion: 1,
          envelope,
          ...(recorderUid ? { enteredForRecorderUid: recorderUid } : {}),
        }),
        cache: 'no-store',
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not store the backfilled hour.');
      setStatus('Backfilled hour stored. It now appears everywhere a normal session does, highlighted in the hourly view.');
      setGrid(emptyGrid());
      setNote('');
      onSubmitted();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not store the backfilled hour.');
    } finally { setBusy(false); }
  }

  return (
    <section className="backfill-form" aria-label="Backfill a missed hour">
      <h3>Backfill a missed hour from paper</h3>
      <p>
        For a wholly missed hour only: pick a past date and hour with no session, enter the
        paper readings (blank means not recorded), and submit. Every reading is registered at
        the exact start of that hour. Hours that already have a session cannot be backfilled.
      </p>
      <form onSubmit={submit}>
        <div className="backfill-controls">
          <label htmlFor="backfill-day">Date</label>
          <input
            id="backfill-day"
            type="date"
            value={day}
            onChange={event => setDay(event.target.value)}
          />
          <label htmlFor="backfill-hour">Hour (local)</label>
          <select id="backfill-hour" value={hourSlot} onChange={event => setHourSlotSel(event.target.value)}>
            {hourOptions.map(option => (
              <option key={option.hourSlot} value={option.hourSlot} disabled={option.hasSession}>
                {option.label}{option.hasSession ? ' — has a session' : ''}
              </option>
            ))}
          </select>
          <label htmlFor="backfill-recorder">Recorder on shift (optional)</label>
          <select id="backfill-recorder" value={recorderUid} onChange={event => setRecorderUid(event.target.value)}>
            <option value="">Not specified</option>
            {recorders.map(recorder => (
              <option key={recorder.uid} value={recorder.uid}>{recorder.email}</option>
            ))}
          </select>
          <label htmlFor="backfill-note">Note (optional)</label>
          <input
            id="backfill-note"
            type="text"
            value={note}
            maxLength={500}
            onChange={event => setNote(event.target.value)}
          />
        </div>
        {blockedReason && <p role="status" className="backfill-blocked">{blockedReason}</p>}
        <div className="backfill-table-wrap">
          <table className="backfill-table">
            <thead>
              <tr>
                <th scope="col">Row</th>
                <th scope="col">Temp (°C)</th>
                <th scope="col">Temp empty</th>
                <th scope="col">Product (°C)</th>
                <th scope="col">Product empty</th>
              </tr>
            </thead>
            <tbody>
              {grid.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  <th scope="row">{rowIndex + 1}</th>
                  {(['temp', 'product'] as const).map(field => (
                    <React.Fragment key={field}>
                      <td>
                        <input
                          aria-label={`Row ${rowIndex + 1} ${field}`}
                          inputMode="decimal"
                          value={row[field].text}
                          disabled={busy || row[field].empty}
                          onChange={event => updateCell(rowIndex, field, { text: event.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          aria-label={`Row ${rowIndex + 1} ${field} empty`}
                          type="checkbox"
                          checked={row[field].empty}
                          disabled={busy}
                          onChange={event => updateCell(rowIndex, field, { empty: event.target.checked })}
                        />
                      </td>
                    </React.Fragment>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button type="submit" disabled={busy || Boolean(blockedReason)}>
          {busy ? 'Submitting…' : 'Submit backfilled hour'}
        </button>
        <p role="status">{status}</p>
      </form>
    </section>
  );
}
