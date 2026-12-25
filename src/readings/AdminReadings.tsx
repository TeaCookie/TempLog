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
import { resolveRowDoor, type LayoutVersion } from './layouts';
import {
  type DoorIdResolver,
  type UnitTypesConfig,
} from './unit-types';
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

export function AdminReadings({ privateKeyPem, managerIdentityId, unitTypesConfig, resolveDoorId, sharedSessions }: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Decrypted private unit types + limits (#29); highlighting also needs the #28 door resolver. */
  unitTypesConfig?: UnitTypesConfig | null;
  resolveDoorId?: DoorIdResolver;
  /** Dashboard-owned shared dataset (Sessions + History tabs); falls back to a private store standalone. */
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
  const [printFrom, setPrintFrom] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [printTo, setPrintTo] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [printLoading, setPrintLoading] = React.useState(false);
  const [printStatus, setPrintStatus] = React.useState('');
  const [printHalf, setPrintHalf] = React.useState<PrintHourHalf>('first');
  // #29 highlighting resolves doors through the #28 layouts loaded below
  // unless the caller supplied its own resolver.
  const effectiveResolveDoorId: DoorIdResolver = resolveDoorId
    ?? ((rowNumber, hourSlot) => resolveRowDoor(layouts, hourSlot, rowNumber)?.doorId ?? undefined);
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
    if (latestDay) { setTableDay(latestDay); setPrintFrom(latestDay); setPrintTo(latestDay); }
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

  const DAY_MS = 24 * 60 * 60 * 1000;
  const exportMenuRef = React.useRef<HTMLDetailsElement | null>(null);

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
      setPrintStatus('No sessions loaded yet. Load sessions first.');
      return;
    }
    setPrintFrom(days[0]);
    setPrintTo(days[days.length - 1]);
  }

  // Export is save-as only (CSV / JSON / Excel): it downloads files
  // built on this device from the shared decrypted store and never
  // opens a print dialog. Printing lives on the Print button below.
  async function exportRange(format: 'csv' | 'json' | 'excel') {
    exportMenuRef.current?.removeAttribute('open');
    const requested = localDateRangeToMs(printFrom, printTo);
    if (!requested) {
      setPrintStatus('Choose a valid day range with the from date on or before the to date.');
      return;
    }
    const loadedSessions = shared.loaded;
    if (loadedSessions === null) {
      setPrintStatus('No sessions loaded yet. Load sessions first.');
      return;
    }
    setPrintLoading(true);
    setPrintStatus('');
    try {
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
      const grids = buildDayGrids(inputs, shared.layouts, { fromDay: printFrom, toDay: printTo });
      if (grids.length === 0) {
        setPrintStatus('No days in this range to export. Pick another range or load sessions first.');
        return;
      }
      const { downloadDayGridExcel } = await import('./day-grid-excel');
      await downloadDayGridExcel(grids);
      setPrintStatus(`Exported ${grids.length} day${grids.length === 1 ? '' : 's'} as Excel for ${printFrom} to ${printTo} on this device. Nothing was sent to the server.`);
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not export the selected range.');
    } finally { setPrintLoading(false); }
  }

  // Print builds the day grids straight from the shared decrypted
  // store for the picked range (no reload, no on-screen preview) and
  // prints the generated standalone document through a hidden iframe.
  // The reserve popup is opened synchronously in the click gesture so
  // the fallback route stays available if iframe printing fails.
  async function printRange() {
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
    const loadedSessions = shared.loaded;
    if (loadedSessions === null) {
      setPrintStatus('No sessions loaded yet. Load sessions first.');
      return;
    }
    const popup = window.open('', '_blank');
    setPrintLoading(true);
    setPrintStatus('');
    try {
      // Only a token may be needed for the older-server per-session
      // voids fallback inside inputsForRange.
      const inputs = await inputsForRange(loadedSessions, range);
      const grids = buildDayGrids(inputs, shared.layouts, { fromDay: printFrom, toDay: printTo });
      if (grids.length === 0) {
        popup?.close();
        setPrintStatus('No days in this range to print. Pick another range or load sessions first.');
        return;
      }
      const html = buildPrintDocumentHtml(grids, { hourHalf: printHalf });
      const clampNote = clamped.clamped
        ? ` Range limited to ${MAX_PRINT_DAYS} days inside the retained history.`
        : '';
      const summary = `${inputs.length} session${inputs.length === 1 ? '' : 's'} decrypted in range. ${grids.length} day${grids.length === 1 ? '' : 's'} ready.${clampNote}`;
      setPrintStatus(summary + ' Opening the print dialog; choose Save as PDF there.');
      try {
        const via = await printStandaloneHtml(html, { popup });
        setPrintStatus(
          summary + (via === 'popup'
            ? ' Hidden-frame printing was unavailable, so the print document opened in a tab that closes after printing; choose Save as PDF there.'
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
    } finally { setPrintLoading(false); }
  }

  async function rewrapForAllManagers() {
    if (!managerIdentityId || rewrapping) return;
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
          <button type="button" disabled={printLoading} onClick={() => void printRange()}>Print</button>
          <button
            type="button"
            disabled={printLoading}
            onClick={() => {
              if (shared.loaded) {
                fillAllRange(shared.loaded);
              } else {
                void shared.refresh().then(result => fillAllRange(result.sessions));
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
              disabled={printLoading}
              onClick={() => setPrintHalf('first')}
            >
              First half
            </button>
            <button
              type="button"
              className={printHalf === 'second' ? 'print-half-active' : undefined}
              aria-pressed={printHalf === 'second'}
              disabled={printLoading}
              onClick={() => setPrintHalf('second')}
            >
              Second half
            </button>
          </span>
          <details className="export-dropdown" ref={exportMenuRef}>
            <summary>Export</summary>
            <div className="export-menu" role="menu" aria-label="Export file type">
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('csv')}>CSV</button>
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('json')}>JSON</button>
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('excel')}>Excel</button>
            </div>
          </details>
        </div>
        <p role="status">{printStatus}</p>
      </section>
      {managerIdentityId && (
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
          unitTypesConfig={unitTypesConfig}
          resolveDoorId={effectiveResolveDoorId}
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
