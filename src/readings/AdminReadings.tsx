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

function isSessionPayload(value: unknown): value is SessionPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<SessionPayload>;
  return payload.version === 1 && typeof payload.hourSlot === 'string' && Array.isArray(payload.rows) &&
    payload.rows.length === 50 && payload.rows.every((row, index) =>
      row && row.number === index + 1 && row.temp && row.product &&
      Array.isArray(row.temp.history) && Array.isArray(row.product.history));
}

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
  const [layouts, setLayouts] = React.useState<LayoutVersion[]>([]);
  const [view, setView] = React.useState<'exact' | 'hourly'>('exact');
  const [hourlyRow, setHourlyRow] = React.useState(1);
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
      <button type="button" disabled={loading} onClick={() => void loadSessions()}>{loading ? 'Loading...' : 'Load sessions'}</button>
      <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('csv')}>Export CSV</button>
      <button type="button" disabled={loading || sessions.length === 0} title={sessions.length === 0 ? 'Load and decrypt sessions first' : 'Download the decrypted sessions loaded on this device'} onClick={() => exportDecrypted('json')}>Export JSON</button>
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
        return (
          <section key={record.id} aria-label={'Session ' + record.hourSlot}>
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
