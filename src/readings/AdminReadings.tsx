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
  buildDayGraphReadings,
  dayGraphBounds,
  dayGraphFieldPoints,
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
  buildDayGrids,
  clampPrintDayRange,
  type DayGridDay,
} from './day-grid';
import { localDateRangeToMs } from './day-graph';
import { PrintDayGrids } from './DayGridPrint';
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
  const [graphDay, setGraphDay] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [tableDay, setTableDay] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [backfillOpen, setBackfillOpen] = React.useState(false);
  const [graphRow, setGraphRow] = React.useState(1);
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [view, setView] = React.useState<'exact' | 'hourly'>('exact');
  const [tableField, setTableField] = React.useState<ReadingField>('temp');
  const [hourlyRow, setHourlyRow] = React.useState(1);
  const [printFrom, setPrintFrom] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [printTo, setPrintTo] = React.useState(() => localDayKey(new Date().toISOString()) ?? '');
  const [printGrids, setPrintGrids] = React.useState<DayGridDay[]>([]);
  const [printRangeKey, setPrintRangeKey] = React.useState('');
  const [printLoading, setPrintLoading] = React.useState(false);
  const [printStatus, setPrintStatus] = React.useState('');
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
    if (latestDay) { setGraphDay(latestDay); setTableDay(latestDay); setPrintFrom(latestDay); setPrintTo(latestDay); }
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

  async function exportRange(format: 'csv' | 'json' | 'excel' | 'pdf') {
    exportMenuRef.current?.removeAttribute('open');
    const requested = localDateRangeToMs(printFrom, printTo);
    if (!requested) {
      setPrintStatus('Choose a valid day range with the from date on or before the to date.');
      return;
    }
    setPrintLoading(true);
    setPrintStatus('');
    try {
      const refreshed = shared.loaded
        ? { sessions: shared.loaded, layouts: shared.layouts }
        : await shared.refresh();
      if (format === 'csv' || format === 'json') {
        const exportedAt = new Date().toISOString();
        const inputs = refreshed.sessions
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
      const inputs = await inputsForRange(refreshed.sessions, requested);
      const grids = buildDayGrids(inputs, refreshed.layouts, { fromDay: printFrom, toDay: printTo });
      if (grids.length === 0) {
        setPrintStatus('No days in this range to export. Pick another range or load sessions first.');
        return;
      }
      if (format === 'excel') {
        const { downloadDayGridExcel } = await import('./day-grid-excel');
        await downloadDayGridExcel(grids);
        setPrintStatus(`Exported ${grids.length} day${grids.length === 1 ? '' : 's'} as Excel for ${printFrom} to ${printTo} on this device. Nothing was sent to the server.`);
      } else {
        setPrintGrids(grids);
        setPrintRangeKey(`${printFrom}/${printTo}`);
        setPrintStatus(`${grids.length} day${grids.length === 1 ? '' : 's'} ready — choose Save as PDF in the print dialog.`);
        window.setTimeout(() => window.print(), 60);
      }
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not export the selected range.');
    } finally { setPrintLoading(false); }
  }

  async function loadPrintRange() {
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
    setPrintLoading(true);
    setPrintStatus('');
    try {
      // Print range derives from the shared full-window dataset; only a
      // token is needed for the older-server per-session voids fallback.
      const refreshed = shared.loaded
        ? { sessions: shared.loaded, layouts: shared.layouts }
        : await shared.refresh();
      const inputs = await inputsForRange(refreshed.sessions, range);
      const grids = buildDayGrids(inputs, refreshed.layouts, { fromDay: printFrom, toDay: printTo });
      setPrintGrids(grids);
      setPrintRangeKey(`${printFrom}/${printTo}`);
      setPrintStatus(
        (inputs.length + ' sessions decrypted in range. ' +
          grids.length + ' day' + (grids.length === 1 ? '' : 's') + ' ready to print or export.') +
        (clamped.clamped ? ' Range limited to 7 days inside the retained history.' : ''),
      );
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not load the print range.');
    } finally { setPrintLoading(false); }
  }

  const activePrintGrids = printRangeKey === `${printFrom}/${printTo}` ? printGrids : [];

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

  const graphPoints = React.useMemo(() => buildDayGraphReadings(
    sessions.map(({ record, payload }) => ({
      sessionId: record.id,
      accountId: record.accountId,
      hourSlot: record.hourSlot,
      payload,
      voids: voidsBySession[record.id] ?? record.voids,
    })),
    { day: graphDay, row: graphRow },
  ), [sessions, voidsBySession, graphDay, graphRow]);
  const graphBounds = dayGraphBounds(graphPoints);
  const graphWidth = 640;
  const graphHeight = 240;
  const graphPad = { left: 48, right: 16, top: 16, bottom: 32 };
  const paddedBounds = React.useMemo(() => {
    if (!graphBounds) return null;
    const timeSpan = graphBounds.maxTimeMs - graphBounds.minTimeMs;
    const valueSpan = graphBounds.maxValue - graphBounds.minValue;
    const timePad = timeSpan > 0 ? timeSpan * 0.02 : 30 * 60 * 1000;
    const valuePad = valueSpan > 0 ? valueSpan * 0.1 : 1;
    return {
      minTimeMs: graphBounds.minTimeMs - timePad,
      maxTimeMs: graphBounds.maxTimeMs + timePad,
      minValue: graphBounds.minValue - valuePad,
      maxValue: graphBounds.maxValue + valuePad,
    };
  }, [graphBounds]);
  function projectGraphPoint(point: { timeMs: number; value: number | null }) {
    if (!paddedBounds || point.value === null) return null;
    const x = graphPad.left + (point.timeMs - paddedBounds.minTimeMs) / (paddedBounds.maxTimeMs - paddedBounds.minTimeMs) * (graphWidth - graphPad.left - graphPad.right);
    const y = graphPad.top + (1 - (point.value - paddedBounds.minValue) / (paddedBounds.maxValue - paddedBounds.minValue)) * (graphHeight - graphPad.top - graphPad.bottom);
    return { x, y };
  }
  const graphLine = (field: ReadingField) => dayGraphFieldPoints(graphPoints, field)
    .filter(point => point.kind === 'value')
    .map(point => { const projected = projectGraphPoint(point); return projected ? `${projected.x},${projected.y}` : ''; })
    .filter(Boolean)
    .join(' ');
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
        <p>Pick a day range, or All for every loaded session. Export downloads the decrypted sessions in that range on this device only; PDF opens the browser print dialog (Save as PDF), one landscape page per day. The bottom initials row is left blank for pen initials.</p>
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
          <button type="button" disabled={printLoading} onClick={() => void loadPrintRange()}>{printLoading ? 'Loading range...' : 'Load print range'}</button>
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
          <details className="export-dropdown" ref={exportMenuRef}>
            <summary>Export</summary>
            <div className="export-menu" role="menu" aria-label="Export file type">
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('csv')}>CSV</button>
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('json')}>JSON</button>
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('excel')}>Excel</button>
              <button type="button" role="menuitem" disabled={printLoading} onClick={() => void exportRange('pdf')}>PDF</button>
            </div>
          </details>
        </div>
        {printGrids.length > 0 && activePrintGrids.length === 0 && (
          <p>Range changed — load the print range again to update the preview grids.</p>
        )}
        <p role="status">{printStatus}</p>
      </section>
      {managerIdentityId && (
        <button type="button" disabled={rewrapping} onClick={() => void rewrapForAllManagers()}>
          {rewrapping ? 'Rewrapping…' : 'Rewrap retained sessions for all current managers (owner)'}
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
      <section className="day-graph" aria-label="Day graph for chosen row">
        <h3>Day graph for chosen row (exact view)</h3>
        <p>Temp and product lines for one row over one local day. Exact view shows every reading, including readings from two recorders in the same hour. Voided readings stay visible but faded and excluded; empty product is distinct from missed.</p>
        <div className="day-graph-controls">
          <label htmlFor="day-graph-day">Day</label>
          <input
            id="day-graph-day"
            type="date"
            value={graphDay}
            onChange={event => setGraphDay(event.target.value)}
          />
          <label htmlFor="day-graph-row">Row</label>
          <select
            id="day-graph-row"
            value={graphRow}
            onChange={event => setGraphRow(Number(event.target.value))}
          >
            {Array.from({ length: 50 }, (_, index) => (
              <option key={index + 1} value={index + 1}>{index + 1}</option>
            ))}
          </select>
        </div>
        {sessions.length === 0 ? (
          <p>Load sessions to see the day graph.</p>
        ) : graphPoints.length === 0 ? (
          <p>No readings for row {graphRow} on {graphDay}.</p>
        ) : (
          <>
            <p>
              Temp ({dayGraphFieldPoints(graphPoints, 'temp').length} readings) · Product ({dayGraphFieldPoints(graphPoints, 'product').length} readings) · {new Set(graphPoints.map(point => point.accountId)).size} recorder(s)
            </p>
            {paddedBounds && (
              <svg className="day-graph-svg" viewBox={`0 0 ${graphWidth} ${graphHeight}`} role="img" aria-label={`Day graph for row ${graphRow} on ${graphDay}`}>
                {graphLine('temp') && <polyline points={graphLine('temp')} fill="none" stroke="#b91c1c" strokeWidth="2" />}
                {graphLine('product') && <polyline points={graphLine('product')} fill="none" stroke="#1d4ed8" strokeWidth="2" strokeDasharray="6 3" />}
                {graphPoints.map((point, index) => {
                  const label = `${point.field === 'temp' ? 'Temp' : 'Product'} ${point.kind === 'value' ? `${point.value} °C` : 'Empty'} at ${new Date(point.recordedAt).toLocaleString()} from ${point.accountId}${point.voided ? ' (void, excluded)' : ''}`;
                  if (point.kind === 'empty') {
                    const x = graphPad.left + (point.timeMs - paddedBounds.minTimeMs) / (paddedBounds.maxTimeMs - paddedBounds.minTimeMs) * (graphWidth - graphPad.left - graphPad.right);
                    return (
                      <g key={`${point.sessionId}:${point.field}:${point.recordedAt}:${index}`} opacity={point.voided ? 0.45 : 1}>
                        <title>{label}</title>
                        <path d={`M ${x - 5} ${graphHeight - graphPad.bottom - 5} L ${x + 5} ${graphHeight - graphPad.bottom + 5} M ${x + 5} ${graphHeight - graphPad.bottom - 5} L ${x - 5} ${graphHeight - graphPad.bottom + 5}`} stroke={point.field === 'temp' ? '#b91c1c' : '#1d4ed8'} strokeWidth="2" />
                      </g>
                    );
                  }
                  const projected = projectGraphPoint(point);
                  if (!projected) return null;
                  return (
                    <circle
                      key={`${point.sessionId}:${point.field}:${point.recordedAt}:${index}`}
                      cx={projected.x}
                      cy={projected.y}
                      r="4"
                      fill={point.field === 'temp' ? '#b91c1c' : '#1d4ed8'}
                      fillOpacity={point.voided ? 0.25 : 1}
                      stroke={point.field === 'temp' ? '#b91c1c' : '#1d4ed8'}
                      strokeWidth={point.voided ? 2 : 0}
                      opacity={point.voided ? 0.45 : 1}
                    >
                      <title>{label}</title>
                    </circle>
                  );
                })}
              </svg>
            )}
            <ul aria-label="Exact readings for chosen row">
              {graphPoints.map((point, index) => (
                <li key={`${point.sessionId}:${point.field}:${point.recordedAt}:${index}`} style={point.voided ? { opacity: 0.45 } : undefined}>
                  {new Date(point.recordedAt).toLocaleString()} · {point.field === 'temp' ? 'Temp' : 'Product'}: {point.kind === 'value' ? `${point.value} °C` : 'Empty'} · {point.accountId}{point.voided ? ' (void, excluded)' : ''}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      {view === 'exact' && (
        <ManagerReadingsTable
          sessions={sessions}
          field={tableField}
          day={tableDay}
          onDayChange={setTableDay}
          onFieldChange={setTableField}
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
          <h3>Hourly view — row {hourlyRow}</h3>
          <p>Latest reading per hour. Empty means the cooler was marked empty; Gap (missed) means no reading was recorded for that hour. Highlighted hours were backfilled from paper by a manager.</p>
          {hourlySeries.length === 0 ? (
            <p>No sessions loaded yet. Load sessions to see the hourly view.</p>
          ) : (
            <ol>
              {hourlySeries.map(row => (
                <li key={row.hourSlot} data-hour-slot={row.hourSlot} className={row.backfilled ? 'hourly-backfilled' : undefined}>
                  {new Date(row.hourSlot).toLocaleString()}
                  {' · '}Temp: <span data-kind={row.temp.kind} className={row.temp.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.temp)}>{formatHourlyPoint(row.temp)}</span>
                  {' · '}Product: <span data-kind={row.product.kind} className={row.product.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.product)}>{formatHourlyPoint(row.product)}</span>
                  {row.backfilled && (
                    <span data-backfill="true"> · {row.backfill ? formatBackfillProvenance(row.backfill) : 'Backfilled from paper'}</span>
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
      <PrintDayGrids grids={activePrintGrids} />
    </section>
  );
}
