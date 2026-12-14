import React from 'react';
import { getApiToken } from '../auth';
import { decryptSession, type EncryptedSession } from './session-crypto';
import {
  cellKey,
  isVoided,
  summarizeSession,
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
  runBulkRevert,
  runRevertUndo,
  runSessionRevert,
  runRewrapOperation,
  type RevertScope,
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
import {
  annotateSessionRows,
  groupByHousing,
  resolveRowDoor,
  type LayoutVersion,
} from './layouts';
import {
  countOutOfRangeReadings,
  highlightForRow,
  type DoorIdResolver,
  type UnitTypesConfig,
} from './unit-types';
import {
  buildHourlySeries,
  formatHourlyPoint,
  type HourlyPoint,
  type HourlySessionInput,
} from './hourly-view';

type EncryptedSessionRecord = {
  id: string; accountId: string; deviceId: string; hourSlot: string;
  recordingStatus: 'draft' | 'finalized'; syncStatus: 'pending' | 'complete'; snapshotVersion: number;
  envelope: EncryptedSession; uploadedAt: string; updatedAt: string;
  voids?: VoidAnnotation[];
};

function formatAverage(average: number | null): string {
  return average === null ? 'no counted readings' : average.toFixed(1) + ' °C';
}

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
  const [reverting, setReverting] = React.useState('');
  const [graphDay, setGraphDay] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [graphRow, setGraphRow] = React.useState(1);
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [view, setView] = React.useState<'exact' | 'hourly'>('exact');
  const [hourlyRow, setHourlyRow] = React.useState(1);
  // #29 highlighting resolves doors through the #28 layouts loaded below
  // unless the caller supplied its own resolver.
  const effectiveResolveDoorId: DoorIdResolver = resolveDoorId
    ?? ((rowNumber, hourSlot) => resolveRowDoor(layouts, hourSlot, rowNumber)?.doorId ?? undefined);
  const [bulkAccount, setBulkAccount] = React.useState('');
  const [bulkSince, setBulkSince] = React.useState('');
  const [bulkBusy, setBulkBusy] = React.useState(false);
  // Exact view is summary-first: rows stay collapsed until a manager asks
  // for them, so 90 days of sessions scan as one summary line each instead
  // of thousands of per-cell buttons.
  const [expandedSessions, setExpandedSessions] = React.useState<ReadonlySet<string>>(new Set());

  function toggleSessionRows(sessionId: string) {
    setExpandedSessions(previous => {
      const next = new Set(previous);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }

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
      if (latestDay) setGraphDay(latestDay);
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
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not update the void state.'); }
    finally { setBusyCell(''); }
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
        const result = await response.json() as { error?: string };
        if (!response.ok) throw new Error(result.error ?? 'Request failed.');
        return result as T;
      },
    };
  }

  async function fetchCurrentManagers(api: RewrapApi) {
    const publicKeys = await api.request<{
      managers?: Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>;
    }>('/api/readings/public-key');
    if (!publicKeys.managers?.length) throw new Error('No current manager keys are available.');
    return publicKeys.managers;
  }

  async function revertSession(record: EncryptedSessionRecord, scope: RevertScope) {
    if (!managerIdentityId || reverting) return;
    const label = scope.kind === 'session' ? 'the whole session' : scope.kind === 'row' ? `row ${scope.row}` : `row ${scope.row} ${scope.field}`;
    setReverting(label); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const api = makeApi(token);
      const targetManagers = await fetchCurrentManagers(api);
      const ack = await runSessionRevert(api, {
        sessionId: record.id,
        currentVersion: record.snapshotVersion,
        envelope: record.envelope,
        privateKeyPem,
        ownManagerIdentityId: managerIdentityId,
        targetManagers,
        scope,
      });
      await loadSessions();
      setStatus(`Reverted ${label} in the ${record.hourSlot} session. Snapshot version ${ack.snapshotVersion} is live; undo is available until the session expires.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not revert the session.'); }
    finally { setReverting(''); }
  }

  async function undoRevert(record: EncryptedSessionRecord) {
    if (reverting) return;
    setReverting('undo'); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const ack = await runRevertUndo(makeApi(token), { sessionId: record.id });
      await loadSessions();
      setStatus(`Undid the last revert for the ${record.hourSlot} session. Snapshot version ${ack.snapshotVersion} is live.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not undo the revert.'); }
    finally { setReverting(''); }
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

  async function bulkRevertUploads() {
    if (!managerIdentityId || bulkBusy || reverting) return;
    const accountIds = [...new Set(sessions.map(({ record }) => record.accountId))];
    const accountUid = accountIds.includes(bulkAccount) ? bulkAccount : (accountIds[0] ?? '');
    const since = new Date(bulkSince);
    if (!accountUid || Number.isNaN(since.getTime())) return;
    setBulkBusy(true); setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const api = makeApi(token);
      const targetManagers = await fetchCurrentManagers(api);
      const ack = await runBulkRevert(api, {
        accountUid,
        since,
        sessions: sessions.map(({ record }) => record),
        privateKeyPem,
        ownManagerIdentityId: managerIdentityId,
        targetManagers,
      });
      await loadSessions();
      setStatus(`Bulk-reverted ${ack.revertedCount} upload(s) from ${accountUid} since ${since.toLocaleString()}`
        + (ack.rejectedCount ? `; ${ack.rejectedCount} rejected.` : '.')
        + ' Undo each session separately until it expires.');
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not bulk-revert the uploads.'); }
    finally { setBulkBusy(false); }
  }

  function cellLabel(state: string, value: number | undefined, voided: boolean): string {
    const label = state === 'value' ? value + ' °C' : state === 'empty' ? 'Empty' : 'Not recorded';
    return voided ? label + ' (void, excluded)' : label;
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
          const result = await response.json() as { error?: string };
          if (!response.ok) throw new Error(result.error ?? 'Rewrap request failed.');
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
  const bulkAccounts = [...new Set(sessions.map(({ record }) => record.accountId))];
  const bulkAccountValue = bulkAccounts.includes(bulkAccount) ? bulkAccount : (bulkAccounts[0] ?? '');

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin sessions</h2>
      <p>Complete hourly sessions are fetched as encrypted blobs and decrypted in this browser using your unlocked admin key. The server cannot inspect values or reading history. Void annotations (row and field only, no values) are the one exception: they are stored unencrypted server-side so every manager shares the same void state after finalization. Exports are generated here, on this device, from the decrypted sessions in memory.</p>
      <div className="toolbar-row">
        <button type="button" disabled={loading} onClick={() => void loadSessions()}>{loading ? 'Loading...' : 'Load sessions'}</button>
        <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('csv')}>Export CSV</button>
        <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('json')}>Export JSON</button>
      </div>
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
      {managerIdentityId && bulkAccounts.length > 0 && (
        <div>
          <label>
            Bulk-revert uploads from{' '}
            <select value={bulkAccountValue} onChange={(event) => setBulkAccount(event.target.value)}>
              {bulkAccounts.map(accountId => <option key={accountId} value={accountId}>{accountId}</option>)}
            </select>
          </label>{' '}
          <label>
            since{' '}
            <input type="datetime-local" value={bulkSince} onChange={(event) => setBulkSince(event.target.value)} />
          </label>{' '}
          <button type="button" disabled={bulkBusy || !!reverting || !bulkSince} onClick={() => void bulkRevertUploads()}>
            {bulkBusy ? 'Bulk-reverting…' : 'Bulk-revert uploads since chosen time'}
          </button>
        </div>
      )}
      <p role="status">{status}</p>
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
      {view === 'exact' && sessions.map(({ record, payload }) => {
        const voids = voidKeySet(voidsBySession[record.id] ?? record.voids);
        const summary = summarizeSession(payload, voids);
        const finalized = record.recordingStatus === 'finalized';
        // Join the layout version effective at this session's hour slot:
        // row numbers become permanent doors/housings for display, so a
        // renumbered door keeps its earlier readings.
        const annotatedRows = annotateSessionRows(payload.rows, payload.hourSlot, layouts);
        const annotationByRow = new Map(annotatedRows.map(row => [row.number, row]));
        const housingGroups = groupByHousing(
          annotatedRows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded'),
        ).filter(group => group.housingId !== null);
        // Highlighted limits (#29): pure presentation over decrypted values.
        // Voided readings are excluded (see voiding.ts) and never counted.
        const outOfRangeCount = unitTypesConfig
          ? countOutOfRangeReadings(payload, unitTypesConfig, effectiveResolveDoorId, voids)
          : null;
        const expanded = expandedSessions.has(record.id);
        return (
          <section key={record.id} className="session-card" aria-label={'Session ' + record.hourSlot}>
            <h3>{new Date(record.hourSlot).toLocaleString()} · {record.recordingStatus} · sync {record.syncStatus}</h3>
            <p>{payload.rows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded').length} rows with entries</p>
            {layouts.length > 0 && housingGroups.length > 0 && (
              <p>
                Housing groups: {housingGroups.map(group =>
                  `${group.housingLabel ?? group.housingId} (${group.items.length} door${group.items.length === 1 ? '' : 's'} with entries)`,
                ).join(' · ')}
              </p>
            )}
            <p>
              Temp average: {formatAverage(summary.temp.average)} ({summary.temp.counted} counted
              {summary.temp.voidedValues > 0 ? `, ${summary.temp.voidedValues} voided excluded` : ''})
              {' · '}Product average: {formatAverage(summary.product.average)} ({summary.product.counted} counted
              {summary.product.voidedValues > 0 ? `, ${summary.product.voidedValues} voided excluded` : ''})
            </p>
            {outOfRangeCount !== null && (
              <p>{outOfRangeCount} reading{outOfRangeCount === 1 ? '' : 's'} out of range for their door's unit type limits.</p>
            )}
            {!finalized && <p>Voiding and reverts are available after this session is finalized.</p>}
            {finalized && managerIdentityId && (
              <p>
                <button type="button" disabled={!!reverting} onClick={() => void revertSession(record, { kind: 'session' })}>Revert whole session</button>{' '}
                <button type="button" disabled={!!reverting} onClick={() => void undoRevert(record)}>Undo last revert</button>
              </p>
            )}
            <p>
              <button type="button" aria-expanded={expanded} onClick={() => toggleSessionRows(record.id)}>
                {expanded ? 'Hide rows' : 'Show rows'}
              </button>
            </p>
            {expanded && (
            <ol>
              {payload.rows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded' || isVoided(voids, row.number, 'temp') || isVoided(voids, row.number, 'product')).map(row => (
                <li key={row.number}>
                  Row {row.number}
                  {annotationByRow.get(row.number)?.doorId
                    ? ` · ${annotationByRow.get(row.number)!.doorLabel} · ${annotationByRow.get(row.number)!.housingLabel}`
                    : layouts.length > 0 ? ' · no door mapping for this date' : ''}
                  {( [['temp', 'Temp', row.temp], ['product', 'Product', row.product]] as Array<[ReadingField, string, SessionPayload['rows'][number]['temp']]> ).map(([field, label, cell]) => {
                    const voided = isVoided(voids, row.number, field);
                    const auditKey = `${record.id}:${cellKey(row.number, field)}`;
                    const audit = auditByCell[auditKey];
                    const highlight = unitTypesConfig
                      ? highlightForRow(unitTypesConfig, effectiveResolveDoorId, row.number, payload.hourSlot, field, cell, voided)
                      : undefined;
                    const outOfRange = highlight === 'out-of-range';
                    return (
                      <span
                        key={field}
                        className={outOfRange ? 'limit-out-of-range' : undefined}
                        data-out-of-range={outOfRange ? true : undefined}
                        style={voided ? { opacity: 0.45 } : undefined}
                      >
                        {' · '}{label}: {cellLabel(cell.state, cell.value, voided)}{outOfRange ? ' (out of range)' : ''}{' '}
                        <button
                          type="button"
                          disabled={!finalized || busyCell === auditKey}
                          title={finalized ? undefined : 'Finalize the session before voiding'}
                          onClick={() => void setCellVoid(record.id, row.number, field, !voided)}
                        >
                          {voided ? 'Restore' : 'Void'}
                        </button>{' '}
                        <button
                          type="button"
                          disabled={!finalized || !managerIdentityId || !!reverting || cell.state === 'not-recorded'}
                          title={finalized ? undefined : 'Finalize the session before reverting'}
                          onClick={() => void revertSession(record, { kind: 'cell', row: row.number, field })}
                        >
                          Revert
                        </button>{' '}
                        <button type="button" disabled={busyCell === auditKey} onClick={() => void loadAuditHistory(record.id, row.number, field)}>
                          Audit history
                        </button>
                        {audit && (
                          <span>
                            {audit.length === 0 ? ' No void changes recorded.' : (
                              <ul>
                                {audit.map(entry => (
                                  <li key={entry.id}>
                                    {entry.changedAt ? new Date(entry.changedAt).toLocaleString() : ''} · {entry.managerEmail ?? entry.managerUid} · {entry.previousVoided ? 'void' : 'not void'} → {entry.newVoided ? 'void' : 'not void'}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </span>
                        )}
                      </span>
                    );
                  })}
                  <ul>
                    {[['Temp', row.temp], ['Product', row.product]].map(([field, cell]) => (
                      <li key={String(field)}>{String(field)} history: {(cell as SessionPayload['rows'][number]['temp']).history.length} changes</li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    disabled={!finalized || !managerIdentityId || !!reverting}
                    title={finalized ? undefined : 'Finalize the session before reverting'}
                    onClick={() => void revertSession(record, { kind: 'row', row: row.number })}
                  >
                    Revert row {row.number}
                  </button>
                </li>
              ))}
            </ol>
            )}
          </section>
        );
      })}
      {view === 'hourly' && (
        <section aria-label="Hourly view">
          <h3>Hourly view — row {hourlyRow}</h3>
          <p>Latest reading per hour. Empty means the cooler was marked empty; Gap (missed) means no reading was recorded for that hour.</p>
          {hourlySeries.length === 0 ? (
            <p>No sessions loaded yet. Load sessions to see the hourly view.</p>
          ) : (
            <ol>
              {hourlySeries.map(row => (
                <li key={row.hourSlot} data-hour-slot={row.hourSlot}>
                  {new Date(row.hourSlot).toLocaleString()}
                  {' · '}Temp: <span data-kind={row.temp.kind} className={row.temp.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.temp)}>{formatHourlyPoint(row.temp)}</span>
                  {' · '}Product: <span data-kind={row.product.kind} className={row.product.kind === 'gap' ? 'hourly-gap' : undefined} style={hourlyPointStyle(row.product)}>{formatHourlyPoint(row.product)}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </section>
  );
}
