import React from 'react';
import { getApiToken } from '../auth';
import { ManagerReadingsTable } from './ManagerReadingsTable';
import { decryptSession, type EncryptedSession } from './session-crypto';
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
  utcDayKey,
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
import { isSessionPayload } from './history-graph';
import { fetchDecryptedLayouts } from './layout-store';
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
import { PrintDayGrids } from './DayGridPrint';
import {
  clampHistoryRange,
  dateRangeToMs,
  decryptInChunks,
  formatUtcDateInput,
  historySessionsPath,
  parseUtcDateInput,
} from './history-graph';

type EncryptedSessionRecord = {
  id: string; accountId: string; deviceId: string; hourSlot: string;
  recordingStatus: 'draft' | 'finalized'; syncStatus: 'pending' | 'complete'; snapshotVersion: number;
  envelope: EncryptedSession; uploadedAt: string; updatedAt: string;
  voids?: VoidAnnotation[];
};

export function AdminReadings({ privateKeyPem, managerIdentityId, unitTypesConfig, resolveDoorId }: {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Decrypted private unit types + limits (#29); highlighting also needs the #28 door resolver. */
  unitTypesConfig?: UnitTypesConfig | null;
  resolveDoorId?: DoorIdResolver;
}) {
  const [sessions, setSessions] = React.useState<Array<{ record: EncryptedSessionRecord; payload: SessionPayload }>>([]);
  const [voidsBySession, setVoidsBySession] = React.useState<Record<string, VoidAnnotation[]>>({});
  const [auditByCell, setAuditByCell] = React.useState<Record<string, VoidAuditEntry[]>>({});
  const [busyCell, setBusyCell] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [rewrapping, setRewrapping] = React.useState(false);
  const [graphDay, setGraphDay] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [tableDay, setTableDay] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [graphRow, setGraphRow] = React.useState(1);
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [view, setView] = React.useState<'exact' | 'hourly'>('exact');
  const [tableField, setTableField] = React.useState<ReadingField>('temp');
  const [hourlyRow, setHourlyRow] = React.useState(1);
  const [printFrom, setPrintFrom] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [printTo, setPrintTo] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [printGrids, setPrintGrids] = React.useState<DayGridDay[]>([]);
  const [printRangeKey, setPrintRangeKey] = React.useState('');
  const [printLoading, setPrintLoading] = React.useState(false);
  const [printStatus, setPrintStatus] = React.useState('');
  // #29 highlighting resolves doors through the #28 layouts loaded below
  // unless the caller supplied its own resolver.
  const effectiveResolveDoorId: DoorIdResolver = resolveDoorId
    ?? ((rowNumber, hourSlot) => resolveRowDoor(layouts, hourSlot, rowNumber)?.doorId ?? undefined);
  async function loadSessions() {
    setLoading(true); setStatus(''); setSessions([]); setVoidsBySession({}); setAuditByCell({}); setLayouts([]);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const sessionsPath = managerIdentityId
        ? '/api/sessions?managerIdentityId=' + encodeURIComponent(managerIdentityId)
        : '/api/sessions';
      const response = await fetch(sessionsPath, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      const result = await response.json() as { sessions?: EncryptedSessionRecord[]; error?: string };
      if (!response.ok || !Array.isArray(result.sessions)) throw new Error(result.error ?? 'Could not load encrypted sessions.');
      const decrypted = await Promise.all(result.sessions.map(async record => {
        try {
          const payload = await decryptSession(record.envelope, privateKeyPem, managerIdentityId ? { managerIdentityId } : undefined);
          return isSessionPayload(payload) && payload.hourSlot === record.hourSlot ? { record, payload } : null;
        } catch { return null; }
      }));
      const valid = decrypted.filter((item): item is { record: EncryptedSessionRecord; payload: SessionPayload } => item !== null);
      setSessions(valid);
      // Default the day graph to the UTC day of the newest loaded session.
      const latestDay = valid
        .map(({ record }) => utcDayKey(record.hourSlot))
        .filter((day): day is string => day !== null)
        .sort()
        .pop();
      if (latestDay) { setGraphDay(latestDay); setTableDay(latestDay); setPrintFrom(latestDay); setPrintTo(latestDay); }
      // Join current void annotations at presentation time. The list payload
      // carries them; fall back to the per-session endpoint for older servers.
      const initialVoids: Record<string, VoidAnnotation[]> = {};
      await Promise.all(valid.map(async ({ record }) => {
        if (Array.isArray(record.voids)) { initialVoids[record.id] = record.voids; return; }
        try {
          const voidsResponse = await fetch(`/api/sessions/${record.id}/cells/voids`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
          const voidsResult = await voidsResponse.json() as { voids?: VoidAnnotation[] };
          initialVoids[record.id] = voidsResponse.ok && Array.isArray(voidsResult.voids) ? voidsResult.voids : [];
        } catch { initialVoids[record.id] = []; }
      }));
      setVoidsBySession(initialVoids);
      // Layouts are fetched and decrypted here, on the manager device
      // only; failure degrades to row numbers without hiding sessions.
      let layoutNote = '';
      try {
        const loadedLayouts = await fetchDecryptedLayouts(makeApi(token), { privateKeyPem, managerIdentityId });
        setLayouts(loadedLayouts.layouts);
        if (loadedLayouts.failed > 0) {
          layoutNote = ' ' + loadedLayouts.failed + ' layout version(s) could not be decrypted.';
        }
      } catch {
        layoutNote = ' Layouts could not be loaded, so rows are shown by number only.';
      }
      const failed = result.sessions.length - valid.length;
      setStatus((result.sessions.length === 0 ? 'No sessions stored yet.' :
        failed === 0 ? valid.length + ' encrypted session' + (valid.length === 1 ? '' : 's') + ' decrypted.' :
        valid.length + ' of ' + result.sessions.length + ' sessions decrypted. ' + failed + ' could not be decrypted; encrypted sessions remain stored.') + layoutNote);
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not decrypt stored sessions.'); }
    finally { setLoading(false); }
  }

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
      setVoidsBySession(previous => {
        const current = (previous[sessionId] ?? []).filter(item => !(item.row === row && item.field === field));
        if (voided) current.push({ row, field, voided: true, updatedByEmail: result.changedByEmail ?? null, updatedAt: result.changedAt ?? null });
        return { ...previous, [sessionId]: current };
      });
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

  function makeApi(token: string): RewrapApi {
    return {
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        const response = await fetch(path, {
          ...init,
          headers: { Authorization: 'Bearer ' + token, ...(init?.headers ?? {}) },
          cache: 'no-store',
        });
        const result = await response.json() as { error?: string; operation?: unknown };
        if (!response.ok) throw new Error(result.error ?? 'Request failed.');
        // The readings router wraps operations as { operation }; the
        // rewrap client expects the bare summary (issue #144 adapter fix).
        if (result.operation !== undefined && !(result as { state?: unknown }).state) return result.operation as T;
        return result as T;
      },
    };
  }

  function exportDecrypted(format: 'csv' | 'json') {
    if (sessions.length === 0) {
      setStatus('No decrypted sessions to export. Load sessions first.');
      return;
    }
    try {
      const exportedAt = new Date().toISOString();
      const inputs = sessions.map(({ record, payload }) => ({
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
      setStatus(`Exported ${sessions.length} decrypted session${sessions.length === 1 ? '' : 's'} as ${format.toUpperCase()} on this device. Values, times, rows and doors are included; voided readings are flagged. Nothing was sent to the server.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not export the decrypted sessions.');
    }
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  function handlePrintFromChange(value: string) {
    setPrintFrom(value);
    const fromMs = parseUtcDateInput(value);
    const toMs = parseUtcDateInput(printTo);
    if (fromMs !== null && toMs !== null && toMs - fromMs > 6 * DAY_MS) {
      setPrintTo(formatUtcDateInput(fromMs + 6 * DAY_MS));
    }
  }
  function handlePrintToChange(value: string) {
    setPrintTo(value);
    const fromMs = parseUtcDateInput(printFrom);
    const toMs = parseUtcDateInput(value);
    if (fromMs !== null && toMs !== null && toMs - fromMs > 6 * DAY_MS) {
      setPrintTo(formatUtcDateInput(fromMs + 6 * DAY_MS));
    }
  }

  async function loadPrintRange() {
    const requested = dateRangeToMs(printFrom, printTo);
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
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch(historySessionsPath(range, managerIdentityId), {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store',
      });
      const result = await response.json() as { sessions?: EncryptedSessionRecord[]; error?: string };
      if (!response.ok || !Array.isArray(result.sessions)) throw new Error(result.error ?? 'Could not load encrypted sessions for the range.');
      const decrypted = await decryptInChunks(result.sessions, async record => {
        const payload = await decryptSession(record.envelope, privateKeyPem, managerIdentityId ? { managerIdentityId } : undefined);
        return isSessionPayload(payload) && payload.hourSlot === record.hourSlot ? { record, payload } : null;
      });
      const valid = decrypted.filter((item): item is { record: EncryptedSessionRecord; payload: SessionPayload } => item !== null);
      const inputs = await Promise.all(valid.map(async ({ record, payload }) => {
        let voids: VoidAnnotation[] | undefined = record.voids;
        if (!Array.isArray(voids)) {
          try {
            const voidsResponse = await fetch(`/api/sessions/${record.id}/cells/voids`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
            const voidsResult = await voidsResponse.json() as { voids?: VoidAnnotation[] };
            voids = voidsResponse.ok && Array.isArray(voidsResult.voids) ? voidsResult.voids : [];
          } catch { voids = []; }
        }
        return { sessionId: record.id, hourSlot: record.hourSlot, payload, voids: voidKeySet(voids) };
      }));
      let effectiveLayouts = layouts;
      let layoutNote = '';
      if (effectiveLayouts.length === 0) {
        try {
          const loadedLayouts = await fetchDecryptedLayouts(makeApi(token), { privateKeyPem, managerIdentityId });
          effectiveLayouts = loadedLayouts.layouts;
          setLayouts(loadedLayouts.layouts);
          if (loadedLayouts.failed > 0) layoutNote = ' ' + loadedLayouts.failed + ' layout version(s) could not be decrypted.';
        } catch {
          layoutNote = ' Layouts could not be loaded, so rows are shown by number only.';
        }
      }
      const grids = buildDayGrids(inputs, effectiveLayouts, { fromDay: printFrom, toDay: printTo });
      setPrintGrids(grids);
      setPrintRangeKey(`${printFrom}/${printTo}`);
      const failed = result.sessions.length - valid.length;
      setPrintStatus(
        (valid.length + ' of ' + result.sessions.length + ' sessions decrypted in range. ' +
          grids.length + ' day' + (grids.length === 1 ? '' : 's') + ' ready to print or export.' +
          (failed > 0 ? ' ' + failed + ' could not be decrypted; those cells show as not recorded.' : '')) +
        layoutNote +
        (clamped.clamped ? ' Range limited to 7 days inside the retained history.' : ''),
      );
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not load the print range.');
    } finally { setPrintLoading(false); }
  }

  const activePrintGrids = printRangeKey === `${printFrom}/${printTo}` ? printGrids : [];

  async function downloadExcel() {
    if (activePrintGrids.length === 0) {
      setPrintStatus('Load the print range first.');
      return;
    }
    try {
      const { downloadDayGridExcel } = await import('./day-grid-excel');
      await downloadDayGridExcel(activePrintGrids);
      setPrintStatus(`Exported ${activePrintGrids.length} day${activePrintGrids.length === 1 ? '' : 's'} as Excel on this device. Nothing was sent to the server.`);
    } catch (error) {
      setPrintStatus(error instanceof Error ? error.message : 'Could not export the Excel workbook.');
    }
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
        <button type="button" disabled={loading} onClick={() => void loadSessions()}>{loading ? 'Loading...' : 'Load sessions'}</button>
        <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('csv')}>Export CSV</button>
        <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('json')}>Export JSON</button>
      </div>
      <section className="print-controls" aria-label="Print and Excel by day">
        <h3>Print / Excel by day</h3>
        <p>Pick up to 7 days (one landscape page or sheet per day). The range is fetched and decrypted on this device only; print uses your browser dialog (Save as PDF), Excel downloads a formatted workbook. The bottom initials row is left blank for pen initials.</p>
        <div className="day-graph-controls">
          <label htmlFor="print-from">From</label>
          <input
            id="print-from"
            type="date"
            value={printFrom}
            min={formatUtcDateInput(Date.now() - 90 * DAY_MS)}
            max={new Date().toISOString().slice(0, 10)}
            onChange={event => handlePrintFromChange(event.target.value)}
          />
          <label htmlFor="print-to">To</label>
          <input
            id="print-to"
            type="date"
            value={printTo}
            min={formatUtcDateInput(Date.now() - 90 * DAY_MS)}
            max={new Date().toISOString().slice(0, 10)}
            onChange={event => handlePrintToChange(event.target.value)}
          />
        </div>
        <div className="toolbar-row">
          <button type="button" disabled={printLoading} onClick={() => void loadPrintRange()}>{printLoading ? 'Loading range...' : 'Load print range'}</button>
          <button type="button" disabled={printLoading || activePrintGrids.length === 0} title={activePrintGrids.length === 0 ? 'Load the print range first' : 'Open the browser print dialog (one landscape page per day)'} onClick={() => window.print()}>Print readings</button>
          <button type="button" disabled={printLoading || activePrintGrids.length === 0} title={activePrintGrids.length === 0 ? 'Load the print range first' : 'Download a formatted Excel workbook, one sheet per day'} onClick={() => void downloadExcel()}>Export Excel</button>
        </div>
        {printGrids.length > 0 && activePrintGrids.length === 0 && (
          <p>Range changed — load the print range again to update the print and Excel grids.</p>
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
      <ManagerBackfillForm
        existingHourSlots={sessions.map(({ record }) => record.hourSlot)}
        onSubmitted={() => void loadSessions()}
      />
      <section className="day-graph" aria-label="Day graph for chosen row">
        <h3>Day graph for chosen row (exact view)</h3>
        <p>Temp and product lines for one row over one UTC day. Exact view shows every reading, including readings from two recorders in the same hour. Voided readings stay visible but faded and excluded; empty product is distinct from missed.</p>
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
      <PrintDayGrids grids={activePrintGrids} />
    </section>
  );
}
