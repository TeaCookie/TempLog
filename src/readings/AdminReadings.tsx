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
  runBulkRevert,
  runRevertUndo,
  runSessionRevert,
  runRewrapOperation,
  type RevertScope,
  type RewrapApi,
} from './rewrap-client';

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

export function AdminReadings({ privateKeyPem, managerIdentityId }: { privateKeyPem: string; managerIdentityId?: string }) {
  const [sessions, setSessions] = React.useState<Array<{ record: EncryptedSessionRecord; payload: SessionPayload }>>([]);
  const [voidsBySession, setVoidsBySession] = React.useState<Record<string, VoidAnnotation[]>>({});
  const [auditByCell, setAuditByCell] = React.useState<Record<string, VoidAuditEntry[]>>({});
  const [busyCell, setBusyCell] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [rewrapping, setRewrapping] = React.useState(false);
  const [reverting, setReverting] = React.useState('');
  const [bulkAccount, setBulkAccount] = React.useState('');
  const [bulkSince, setBulkSince] = React.useState('');
  const [bulkBusy, setBulkBusy] = React.useState(false);

  async function loadSessions() {
    setLoading(true); setStatus(''); setSessions([]); setVoidsBySession({}); setAuditByCell({});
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
      const failed = result.sessions.length - valid.length;
      setStatus(result.sessions.length === 0 ? 'No sessions stored yet.' :
        failed === 0 ? valid.length + ' encrypted session' + (valid.length === 1 ? '' : 's') + ' decrypted.' :
        valid.length + ' of ' + result.sessions.length + ' sessions decrypted. ' + failed + ' could not be decrypted; encrypted sessions remain stored.');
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

  const bulkAccounts = [...new Set(sessions.map(({ record }) => record.accountId))];
  const bulkAccountValue = bulkAccounts.includes(bulkAccount) ? bulkAccount : (bulkAccounts[0] ?? '');

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin sessions</h2>
      <p>Complete hourly sessions are fetched as encrypted blobs and decrypted in this browser using your unlocked admin key. The server cannot inspect values or reading history. Void annotations (row and field only, no values) are the one exception: they are stored unencrypted server-side so every manager shares the same void state after finalization.</p>
      <button type="button" disabled={loading} onClick={() => void loadSessions()}>{loading ? 'Loading...' : 'Load sessions'}</button>
      {managerIdentityId && (
        <button type="button" disabled={rewrapping} onClick={() => void rewrapForAllManagers()}>
          {rewrapping ? 'Rewrapping…' : 'Rewrap retained sessions for all current managers (owner)'}
        </button>
      )}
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
      {sessions.map(({ record, payload }) => {
        const voids = voidKeySet(voidsBySession[record.id] ?? record.voids);
        const summary = summarizeSession(payload, voids);
        const finalized = record.recordingStatus === 'finalized';
        return (
          <section key={record.id} aria-label={'Session ' + record.hourSlot}>
            <h3>{new Date(record.hourSlot).toLocaleString()} · {record.recordingStatus} · sync {record.syncStatus}</h3>
            <p>{payload.rows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded').length} rows with entries</p>
            <p>
              Temp average: {formatAverage(summary.temp.average)} ({summary.temp.counted} counted
              {summary.temp.voidedValues > 0 ? `, ${summary.temp.voidedValues} voided excluded` : ''})
              {' · '}Product average: {formatAverage(summary.product.average)} ({summary.product.counted} counted
              {summary.product.voidedValues > 0 ? `, ${summary.product.voidedValues} voided excluded` : ''})
            </p>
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
                  {( [['temp', 'Temp', row.temp], ['product', 'Product', row.product]] as Array<[ReadingField, string, SessionPayload['rows'][number]['temp']]> ).map(([field, label, cell]) => {
                    const voided = isVoided(voids, row.number, field);
                    const auditKey = `${record.id}:${cellKey(row.number, field)}`;
                    const audit = auditByCell[auditKey];
                    return (
                      <span key={field} style={voided ? { opacity: 0.45 } : undefined}>
                        {' · '}{label}: {cellLabel(cell.state, cell.value, voided)}{' '}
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
    </section>
  );
}
