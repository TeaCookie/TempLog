import React from 'react';
import { getApiToken } from '../auth';
import { ManagerReadingsTable } from './ManagerReadingsTable';
import {
  cellKey,
  voidKeySet,
  type ReadingField,
  type SessionPayload,
  type VoidAnnotation,
  type VoidAuditEntry,
} from './voiding';
import {
  localDayKey,
} from './day-graph';
import {
  runRewrapOperation,
  type RewrapApi,
} from './rewrap-client';
import {
  buildCsvExport,
  buildJsonExport,
  downloadExport,
  exportFilename,
} from './data-export';
import { formatBackfillProvenance } from './backfill';
import { ManagerBackfillForm } from './ManagerBackfillForm';
import type { LayoutVersion } from './layouts';
import {
  buildHourlySeries,
  formatHourlyPoint,
  type HourlyPoint,
  type HourlySessionInput,
} from './hourly-view';
import {
  MAX_PRINT_DAYS,
  buildDayGrids,
  clampPrintDayRange,
} from './day-grid';
import { localDateRangeToMs } from './day-graph';
import { buildPrintDocumentHtml, type PrintHourHalf } from './print-document';
import { printStandaloneHtml } from './print-frame';
import {
  clampHistoryRange,
} from './history-graph';
import { useSharedSessions, type SessionListRecord, type SharedSessions } from './shared-sessions';

type EncryptedSessionRecord = SessionListRecord;

export function AdminReadings({ privateKeyPem, managerIdentityId, isOwner, sharedSessions }: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Issue #188: only the designated owner may run the migration rewrap; defaults to non-owner (hidden/no-op). */
  isOwner?: boolean;
  /** Dashboard-owned shared dataset (Sessions + History tabs, incl. layouts); falls back to a private store standalone. */
  sharedSessions?: SharedSessions;
}) {
  const ownShared = useSharedSessions(privateKeyPem, managerIdentityId);
  const shared = sharedSessions ?? ownShared;
  const [sessions, setSessions] = React.useState<Array<{ record: EncryptedSessionRecord; payload: SessionPayload }>>([]);
  const [voidsBySession, setVoidsBySession] = React.useState<Record<string, VoidAnnotation[]>>({});
  const [auditByCell, setAuditByCell] = React.useState<Record<string, VoidAuditEntry[]>>({});
  const [busyCell, setBusyCell] = React.useState('');
  const [status, setStatus] = React.useState('');
  const loading = shared.loading;
  const [rewrapping, setRewrapping] = React.useState(false);
  const [tableDay, setTableDay] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [backfillOpen, setBackfillOpen] = React.useState(false);
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [view, setView] = React.useState<'exact' | 'hourly'>('exact');
  const [hourlyRow, setHourlyRow] = React.useState(1);
  // Print/export controls own their range/half/loading state
  // (PrintExportControls below) so toggling them re-renders only that
  // section, not the readings table.
  async function loadSessions() {
    // The shared store owns the fetch/decrypt; deriving below picks the
    // result up. Reloading (button, backfill submit) is a refresh there.
    await shared.refresh();
  }

  // Derive this tab's view from the shared dataset whenever it (re)loads,
  // so switching Sessions <-> History never re-pulls or re-decrypts.
  React.useEffect(() => {
    if (!shared.loaded) return;
    const valid = shared.loaded;
    let cancelled = false;
    setSessions(valid);
    setLayouts(shared.layouts);
    setStatus(shared.status);
    setAuditByCell({});
    // Default the day graph to the local day of the newest loaded session.
    const latestDay = valid
      .map(({ record }) => localDayKey(record.hourSlot))
      .filter((day): day is string => day !== null)
      .sort()
      .pop();
    if (latestDay) { setTableDay(latestDay); }
    // Join current void annotations at presentation time. The list payload
    // carries them; fall back to the per-session endpoint for older servers.
    void (async () => {
      const initialVoids: Record<string, VoidAnnotation[]> = {};
      const needsFallback = valid.some(({ record }) => !Array.isArray(record.voids));
      const token = needsFallback ? await getApiToken().catch(() => null) : null;
      await Promise.all(valid.map(async ({ record }) => {
        if (Array.isArray(record.voids)) { initialVoids[record.id] = record.voids; return; }
        if (!token) { initialVoids[record.id] = []; return; }
        try {
          const voidsResponse = await fetch(`/api/sessions/${record.id}/cells/voids`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
          const voidsResult = await voidsResponse.json() as { voids?: VoidAnnotation[] };
          initialVoids[record.id] = voidsResponse.ok && Array.isArray(voidsResult.voids) ? voidsResult.voids : [];
        } catch { initialVoids[record.id] = []; }
      }));
      if (!cancelled) setVoidsBySession(initialVoids);
    })();
    return () => { cancelled = true; };
    // shared.status is read at derive time (set together with loaded).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared.loaded, shared.layouts]);

  async function setCellVoid(sessionId: string, row: number, field: ReadingField, voided: boolean) {
    const key = `${sessionId}:${cellKey(row, field)}`;
    setBusyCell(key); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch(`/api/sessions/${sessionId}/cells/${row}/${field}/void`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ voided }),
        cache: 'no-store',
      });
      const result = await response.json() as { error?: string; changedByEmail?: string; changedAt?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not update the void state.');
      const current = (voidsBySession[sessionId] ?? []).filter(item => !(item.row === row && item.field === field));
      if (voided) current.push({ row, field, voided: true, updatedByEmail: result.changedByEmail ?? null, updatedAt: result.changedAt ?? null });
      setVoidsBySession(previous => ({ ...previous, [sessionId]: current }));
      shared.updateRecordVoids(sessionId, current);
      setStatus(voided ? `Row ${row} ${field} voided. It is now excluded from summaries.` : `Row ${row} ${field} restored. It counts in summaries again.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not update the void state.';
      setStatus(message);
      throw error;
    } finally { setBusyCell(''); }
  }

  async function loadAuditHistory(sessionId: string, row: number, field: ReadingField) {
    const key = `${sessionId}:${cellKey(row, field)}`;
    setBusyCell(key);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch(`/api/sessions/${sessionId}/cells/${row}/${field}/void/history`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      const result = await response.json() as { history?: VoidAuditEntry[]; error?: string };
      if (!response.ok || !Array.isArray(result.history)) throw new Error(result.error ?? 'Could not load the audit history.');
      setAuditByCell(previous => ({ ...previous, [key]: result.history ?? [] }));
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not load the audit history.'); }
    finally { setBusyCell(''); }
  }




  async function rewrapForAllManagers() {
    // Defense in depth (#188): the server also 403s non-owners, but never
    // start a migration rewrap from a non-owner session.
    if (!isOwner || !managerIdentityId || rewrapping) return;
    setRewrapping(true);
    setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const api: RewrapApi = {
        async request<T>(path: string, init?: RequestInit): Promise<T> {
          const response = await fetch(path, {
            ...init,
            headers: { Authorization: 'Bearer ' + token, ...(init?.headers ?? {}) },
            cache: 'no-store',
          });
          const result = await response.json() as { error?: string; operation?: unknown };
          if (!response.ok) throw new Error(result.error ?? 'Rewrap request failed.');
          if (result.operation !== undefined && !(result as { state?: unknown }).state) return result.operation as T;
          return result as T;
        },
      };
      const publicKeys = await api.request<{
        managers?: Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>;
      }>('/api/readings/public-key');
      if (!publicKeys.managers?.length) throw new Error('No current manager keys are available.');
      const records = await api.request<{ sessions?: EncryptedSessionRecord[] }>('/api/sessions');
      const retained = (records.sessions ?? []).map(record => ({ id: record.id, envelope: record.envelope }));
      if (!retained.length) {
        setStatus('No retained sessions need rewrapping yet.');
        return;
      }
      const operation = await runRewrapOperation(api, {
        kind: 'migration',
        privateKeyPem,
        ownManagerIdentityId: managerIdentityId,
        targetManagers: publicKeys.managers,
        sessions: retained,
      });
      setStatus(operation.state === 'committed'
        ? 'Retained sessions rewrapped for every current manager. Payloads were not re-encrypted.'
        : `Rewrap is ${operation.state}. ${operation.missingVerifications} manager verification(s) are still needed before commit; sessions remain accessible with their current wraps.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not rewrap retained sessions.');
    } finally { setRewrapping(false); }
  }

  const hourlyInputs: HourlySessionInput[] = sessions.map(({ record, payload }) => ({
    sessionId: record.id,
    hourSlot: record.hourSlot,
    payload,
    voids: voidKeySet(voidsBySession[record.id] ?? record.voids),
  }));
  const hourlySeries = buildHourlySeries(hourlyInputs, hourlyRow);
  const hourlyPointStyle = (point: HourlyPoint) =>
    point.kind !== 'gap' && point.voided ? { opacity: 0.45 } : undefined;

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin sessions</h2>
      <p>Complete hourly sessions are fetched as encrypted blobs and decrypted in this browser using your unlocked admin key. The server cannot inspect values or reading history. Void annotations (row and field only, no values) are the one exception: they are stored unencrypted server-side so every manager shares the same void state after finalization. Exports are generated here, on this device, from the decrypted sessions in memory.</p>
      <div className="toolbar-row">
        <button type="button" disabled={loading} onClick={() => void loadSessions()}>
          {loading ? 'Loading...' : 'Load sessions'}
          {loading && shared.progress && (
            <span className="load-progress" role="progressbar" aria-valuemin={0} aria-valuemax={shared.progress.total} aria-valuenow={shared.progress.done} aria-label="Decrypting sessions">
              <span className="load-progress-fill" style={{ width: `${shared.progress.total > 0 ? Math.round((shared.progress.done / shared.progress.total) * 100) : 0}%` }} />
            </span>
          )}
        </button>
      </div>
      <PrintExportControls shared={shared} voidsBySession={voidsBySession} />
      {isOwner && managerIdentityId && (
        <button type="button" disabled={rewrapping} onClick={() => void rewrapForAllManagers()}>
          {rewrapping ? 'Rewrappingâ€¦' : 'Rewrap retained sessions for all current managers (owner)'}
        </button>
      )}
      <p>
        <button type="button" aria-pressed={view === 'exact'} onClick={() => setView('exact')}>Exact view</button>{' '}
        <button type="button" aria-pressed={view === 'hourly'} onClick={() => setView('hourly')}>Hourly view</button>{' '}
        <label htmlFor="hourly-row">Row</label>{' '}
        <select id="hourly-row" value={hourlyRow} onChange={event => setHourlyRow(Number(event.target.value))}>
          {Array.from({ length: 50 }, (_, index) => index + 1).map(rowNumber => (
            <option key={rowNumber} value={rowNumber}>{rowNumber}</option>
          ))}
        </select>
      </p>
      <p role="status">{status}</p>
      {/* Day graph removed for now; per-row graphs live on the History graph tab. */}
      <p className="day-graph-note">Day graph removed for now — use the History graph tab for per-row graphs over a range.</p>
      {view === 'exact' && (
        <ManagerReadingsTable
          sessions={sessions}
          day={tableDay}
          onDayChange={setTableDay}
          voidsBySession={voidsBySession}
          auditByCell={auditByCell}
          busyCell={busyCell}
          layouts={layouts}
          onVoid={setCellVoid}
          onAudit={loadAuditHistory}
        />
      )}
      {view === 'hourly' && (
        <section aria-label="Hourly view">
          <h3>Hourly view â€” row {hourlyRow}</h3>
          <p>Latest reading per hour. Empty means the cooler was marked empty; Gap (missed) means no reading was recorded for that hour. Highlighted hours were backfilled from paper by a manager.</p>
          {hourlySeries.length === 0 ? (
            <p>No sessions loaded yet. Load sessions to see the hourly view.</p>
          ) : (
            <ol>
              {hourlySeries.map(row => (
                <li key={row.hourSlot} data-hour-slot={row.hourSlot} className={row.backfilled ? 'hourly-backfilled' : undefined}>
                  {new Date(row.hourSlot).toLocaleString()}
                  {' Â· '}Temp: <span data-kind={row.temp.kind} className={row.temp.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.temp)}>{formatHourlyPoint(row.temp)}</span>
                  {' Â· '}Product: <span data-kind={row.product.kind} className={row.product.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.product)}>{formatHourlyPoint(row.product)}</span>
                  {row.backfilled && (
                    <span data-backfill="true"> Â· {row.backfill ? formatBackfillProvenance(row.backfill) : 'Backfilled from paper'}</span>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      <section className="backfill-section" aria-label="Backfill a missed hour">
        <button type="button" aria-expanded={backfillOpen} onClick={() => setBackfillOpen(open => !open)}>
          {backfillOpen ? 'Hide backfill form' : 'Backfill a missed hour from paper'}
        </button>
        {backfillOpen && (
          <ManagerBackfillForm
            existingHourSlots={sessions.map(({ record }) => record.hourSlot)}
            onSubmitted={() => void loadSessions()}
          />
        )}
      </section>
    </section>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Print/export controls (range picker, Print, Export). Owns its range /
// hour-half / busy state so edits re-render only this section instead of
// the whole AdminReadings tree (readings table included). Sessions and
// layouts come from the shared store; first Print/Export lazy-loads via
// ensureLoaded, later ones hit the decrypt cache.
function PrintExportControls({ shared, voidsBySession }: {
  shared: SharedSessions;
  voidsBySession: Record<string, VoidAnnotation[]>;
}) {
  const [printFrom, setPrintFrom] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [printTo, setPrintTo] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  // Reentrancy guard only: controls stay enabled while printing or
  // exporting (the status line reports progress); a second click while
  // busy is ignored instead of locking the UI behind a stuck flag.
  const busyRef = React.useRef(false);
  const [printStatus, setPrintStatus] = React.useState('');
  const [printHalf, setPrintHalf] = React.useState<PrintHourHalf>('first');
  const exportMenuRef = React.useRef<HTMLDetailsElement | null>(null);

  // Default the range to the local day of the newest loaded session
  // whenever the shared dataset (re)loads.
  React.useEffect(() => {
    if (!shared.loaded) return;
    const latestDay = shared.loaded
      .map(({ record }) => localDayKey(record.hourSlot))
      .filter((day): day is string => day !== null)
      .sort()
      .pop();
    if (latestDay) { setPrintFrom(latestDay); setPrintTo(latestDay); }
  }, [shared.loaded]);

  // Day-grid inputs (voids as a key set) for loaded sessions inside a range,
  // fetching per-session voids only for older servers that omit them.
  async function inputsForRange(
    loaded: Array<{ record: EncryptedSessionRecord; payload: SessionPayload }>,
    range: { fromMs: number; toMs: number },
  ) {
    const inRange = loaded.filter(({ record }) => {
      const ms = Date.parse(record.hourSlot);
      return ms >= range.fromMs && ms < range.toMs;
    });
    const needsToken = inRange.some(({ record }) => !Array.isArray(record.voids));
    const token = needsToken ? await getApiToken() : null;
    return Promise.all(inRange.map(async ({ record, payload }) => {
      let voids: VoidAnnotation[] | undefined = record.voids;
      if (!Array.isArray(voids)) {
        if (!token) {
          voids = [];
        } else {
          try {
            const voidsResponse = await fetch(`/api/sessions/${record.id}/cells/voids`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
            const voidsResult = await voidsResponse.json() as { voids?: VoidAnnotation[] };
            voids = voidsResponse.ok && Array.isArray(voidsResult.voids) ? voidsResult.voids : [];
          } catch { voids = []; }
        }
      }
      return { sessionId: record.id, hourSlot: record.hourSlot, payload, voids: voidKeySet(voids) };
    }));
  }

  function fillAllRange(loaded: Array<{ record: EncryptedSessionRecord }>) {
    const days = loaded
      .map(({ record }) => localDayKey(record.hourSlot))
      .filter((day): day is string => day !== null)
      .sort();
    if (days.length === 0) {
      setPrintStatus('No sessions found yet, so there is no range to fill.');
      return;
    }
    setPrintFrom(days[0]);
    setPrintTo(days[days.length - 1]);
  }

  // Export is save-as only (CSV / JSON / Excel): it downloads files
  // built on this device from the shared decrypted store and never
  // opens a print dialog. Printing lives on the Print button below.
  async function exportRange(format: 'csv' | 'json' | 'excel') {
    if (busyRef.current) return;
    exportMenuRef.current?.removeAttribute('open');
    const requested = localDateRangeToMs(printFrom, printTo);
    if (!requested) {
      setPrintStatus('Choose a valid day range with the from date on or before the to date.');
      return;
    }
    busyRef.current = true;
    setPrintStatus('Loading sessions for the selected range…');
    try {
      // Lazy-load on first use: Export no longer requires a prior manual
      // Load; ensureLoaded returns the cache once sessions are loaded.
      const loadResult = await shared.ensureLoaded();
      const loadedSessions = loadResult.sessions;
      if (loadedSessions.length === 0 && loadResult.status && loadResult.status !== 'No sessions stored yet.') {
        setPrintStatus(loadResult.status);
        return;
      }
      setPrintStatus('');
      if (format === 'csv' || format === 'json') {
        const exportedAt = new Date().toISOString();
        const inputs = loadedSessions
          .filter(({ record }) => {
            const ms = Date.parse(record.hourSlot);
            return ms >= requested.fromMs && ms < requested.toMs;
          })
          .map(({ record, payload }) => ({
            sessionId: record.id,
            hourSlot: record.hourSlot,
            payload,
            voids: voidsBySession[record.id] ?? record.voids,
          }));
        const content = format === 'csv'
          ? buildCsvExport(inputs, { exportedAt })
          : buildJsonExport(inputs, { exportedAt });
        downloadExport(
          content,
          exportFilename(format, exportedAt),
          format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
        );
        setPrintStatus(`Exported ${inputs.length} session${inputs.length === 1 ? '' : 's'} as ${format.toUpperCase()} for ${printFrom} to ${printTo} on this device. Nothing was sent to the server.`);
        return;
      }
      const inputs = await inputsForRange(loadedSessions, requested);
      const grids = buildDayGrids(inputs, loadResult.layouts, { fromDay: printFrom, toDay: printTo });
      if (grids.length === 0) {
        setPrintStatus('No days in this range to export. Pick another range.');
        return;
      }
      const { downloadDayGridExcel } = await import('./day-grid-excel');
      await downloadDayGridExcel(grids);
      setPrintStatus(`Exported ${grids.length} day${grids.length === 1 ? '' : 's'} as Excel for ${printFrom} to ${printTo} on this device. Nothing was sent to the server.`);
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not export the selected range.');
    } finally { busyRef.current = false; }
  }
  // Print builds the day grids straight from the shared decrypted
  // store for the picked range (no reload, no on-screen preview) and
  // prints the generated standalone document in a popup tab (see
  // print-frame.ts for why popup-first). The popup is opened
  // synchronously in the click gesture so popup blockers allow it.
  async function printRange() {
    if (busyRef.current) return;
    if (import.meta.env?.DEV) console.log('[templog-print] printRange start');
    const requested = localDateRangeToMs(printFrom, printTo);
    if (!requested) {
      setPrintStatus('Choose a valid date range with the from date on or before the to date.');
      return;
    }
    const range = clampHistoryRange(requested.fromMs, requested.toMs, Date.now());
    const clamped = clampPrintDayRange(printFrom, printTo);
    if (range.fromMs >= range.toMs || clamped.days.length === 0) {
      setPrintStatus('That range is outside the retained history, so there is nothing to print.');
      return;
    }
    // Reserve the popup synchronously in the click gesture (before any
    // await) so the fallback route stays available; the lazy session
    // load happens after, behind the busy guard.
    const popup = window.open('', '_blank');
    busyRef.current = true;
    setPrintStatus('Loading sessions for the selected range…');
    try {
      const loadResult = await shared.ensureLoaded();
      const loadedSessions = loadResult.sessions;
      if (loadedSessions.length === 0 && loadResult.status && loadResult.status !== 'No sessions stored yet.') {
        popup?.close();
        setPrintStatus(loadResult.status);
        return;
      }
      setPrintStatus('');
      if (import.meta.env?.DEV) console.log('[templog-print] sessions ready:', loadedSessions.length);
      // Only a token may be needed for the older-server per-session
      // voids fallback inside inputsForRange.
      const inputs = await inputsForRange(loadedSessions, range);
      const grids = buildDayGrids(inputs, loadResult.layouts, { fromDay: printFrom, toDay: printTo });
      if (grids.length === 0) {
        popup?.close();
        setPrintStatus('No days in this range to print. Pick another range.');
        return;
      }
      const html = buildPrintDocumentHtml(grids, { hourHalf: printHalf });
      const clampNote = clamped.clamped
        ? ` Range limited to ${MAX_PRINT_DAYS} days inside the retained history.`
        : '';
      const summary = `${inputs.length} session${inputs.length === 1 ? '' : 's'} decrypted in range. ${grids.length} day${grids.length === 1 ? '' : 's'} ready.${clampNote}`;
      setPrintStatus(summary + ' Opening the print dialog; choose Save as PDF there.');
      if (import.meta.env?.DEV) console.log('[templog-print] built grids/html, calling transport, html chars:', html.length);
      try {
        const via = await printStandaloneHtml(html, { popup, preferPopup: true });
        if (import.meta.env?.DEV) console.log('[templog-print] transport resolved via', via);
        setPrintStatus(
          summary + (via === 'popup'
            ? ' Print document opened in a tab that closes after printing; choose Save as PDF there.'
            : ' Print dialog opened; choose Save as PDF there.'),
        );
      } catch {
        // No print surface available (the reserve popup was blocked
        // or already used): preserve the old blocked-popup behaviour
        // by downloading the document as HTML the user can print.
        try { popup?.close(); } catch { /* already closed */ }
        downloadExport(html, 'templog-readings-' + printFrom + '-to-' + printTo + '.html', 'text/html;charset=utf-8');
        setPrintStatus(summary + ' Could not open the print dialog here, so the print document was downloaded as HTML instead; open it and print to PDF.');
      }
    } catch (error) {
      try { popup?.close(); } catch { /* already closed */ }
      setPrintStatus(error instanceof Error ? error.message : 'Could not print the selected range.');
    } finally { busyRef.current = false; }
  }

  return (
    <section className="print-controls" aria-label="Select day range">
      <h3>Select day range</h3>
      <p>Pick a day range, or All for every loaded session. Print opens the browser print dialog (Save as PDF) at 11pt, landscape pages of 30 rows and 12 hour slots, with an assignee sign-off row at the end of each day — use First half / Second half when a day has more than 12 slots. Export only downloads files (CSV, JSON, or Excel) generated on this device.</p>
      <div className="day-graph-controls">
        <label htmlFor="print-from">From</label>
        <input
          id="print-from"
          type="date"
          value={printFrom}
          min={localDayKey(new Date(Date.now() - 90 * DAY_MS).toISOString()) ?? ''}
          max={localDayKey(new Date().toISOString()) ?? ''}
          onChange={event => setPrintFrom(event.target.value)}
        />
        <label htmlFor="print-to">To</label>
        <input
          id="print-to"
          type="date"
          value={printTo}
          min={localDayKey(new Date(Date.now() - 90 * DAY_MS).toISOString()) ?? ''}
          max={localDayKey(new Date().toISOString()) ?? ''}
          onChange={event => setPrintTo(event.target.value)}
        />
      </div>
      <div className="toolbar-row">
        <button type="button" onClick={() => void printRange()}>Print</button>
        <button
          type="button"
          onClick={() => {
            if (shared.loaded) {
              fillAllRange(shared.loaded);
            } else {
              void shared.ensureLoaded().then(result => fillAllRange(result.sessions));
            }
          }}
        >
          All
        </button>
        <span className="print-half-toggle" role="group" aria-label="PDF hour slots">
          <span>PDF hours:</span>
          <button
            type="button"
            className={printHalf === 'first' ? 'print-half-active' : undefined}
            aria-pressed={printHalf === 'first'}
            onClick={() => setPrintHalf('first')}
          >
            First half
          </button>
          <button
            type="button"
            className={printHalf === 'second' ? 'print-half-active' : undefined}
            aria-pressed={printHalf === 'second'}
            onClick={() => setPrintHalf('second')}
          >
            Second half
          </button>
        </span>
        <details className="export-dropdown" ref={exportMenuRef}>
          <summary>Export</summary>
          <div className="export-menu" role="menu" aria-label="Export file type">
            <button type="button" role="menuitem" onClick={() => void exportRange('csv')}>CSV</button>
            <button type="button" role="menuitem" onClick={() => void exportRange('json')}>JSON</button>
            <button type="button" role="menuitem" onClick={() => void exportRange('excel')}>Excel</button>
          </div>
        </details>
      </div>
      <p role="status">{printStatus}</p>
    </section>
  );
}
