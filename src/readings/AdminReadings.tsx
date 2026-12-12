import React from 'react';
import { getApiToken } from '../auth';
import { decryptSession, type EncryptedSession } from './session-crypto';
import { runRewrapOperation, type RewrapApi } from './rewrap-client';

type CellChange = { state: 'value'; value: number; recordedAt: string } | { state: 'empty'; recordedAt: string };
type SessionCell = { state: 'not-recorded' | 'value' | 'empty'; value?: number; history: CellChange[] };
type SessionPayload = { version: 1; hourSlot: string; rows: Array<{ number: number; temp: SessionCell; product: SessionCell }> };
type EncryptedSessionRecord = {
  id: string; accountId: string; deviceId: string; hourSlot: string;
  recordingStatus: 'draft' | 'finalized'; syncStatus: 'pending' | 'complete'; snapshotVersion: number;
  envelope: EncryptedSession; uploadedAt: string; updatedAt: string;
};

function isSessionPayload(value: unknown): value is SessionPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<SessionPayload>;
  return payload.version === 1 && typeof payload.hourSlot === 'string' && Array.isArray(payload.rows) &&
    payload.rows.length === 50 && payload.rows.every((row, index) =>
      row && row.number === index + 1 && row.temp && row.product &&
      Array.isArray(row.temp.history) && Array.isArray(row.product.history));
}

export function AdminReadings({ privateKeyPem, managerIdentityId }: { privateKeyPem: string; managerIdentityId?: string }) {
  const [sessions, setSessions] = React.useState<Array<{ record: EncryptedSessionRecord; payload: SessionPayload }>>([]);
  const [status, setStatus] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [rewrapping, setRewrapping] = React.useState(false);

  async function loadSessions() {
    setLoading(true); setStatus(''); setSessions([]);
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
      const failed = result.sessions.length - valid.length;
      setStatus(result.sessions.length === 0 ? 'No sessions stored yet.' :
        failed === 0 ? valid.length + ' encrypted session' + (valid.length === 1 ? '' : 's') + ' decrypted.' :
        valid.length + ' of ' + result.sessions.length + ' sessions decrypted. ' + failed + ' could not be decrypted; encrypted sessions remain stored.');
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not decrypt stored sessions.'); }
    finally { setLoading(false); }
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

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin sessions</h2>
      <p>Complete hourly sessions are fetched as encrypted blobs and decrypted in this browser using your unlocked admin key. The server cannot inspect rows, cell states, values, or reading history.</p>
      <button type="button" disabled={loading} onClick={() => void loadSessions()}>{loading ? 'Loading...' : 'Load sessions'}</button>
      {managerIdentityId && (
        <button type="button" disabled={rewrapping} onClick={() => void rewrapForAllManagers()}>
          {rewrapping ? 'Rewrapping…' : 'Rewrap retained sessions for all current managers (owner)'}
        </button>
      )}
      <p role="status">{status}</p>
      {sessions.map(({ record, payload }) => (
        <section key={record.id} aria-label={'Session ' + record.hourSlot}>
          <h3>{new Date(record.hourSlot).toLocaleString()} · {record.recordingStatus} · sync {record.syncStatus}</h3>
          <p>{payload.rows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded').length} rows with entries</p>
          <ol>
            {payload.rows.filter(row => row.temp.state !== 'not-recorded' || row.product.state !== 'not-recorded').map(row => (
              <li key={row.number}>
                Row {row.number}
                {' · Temp: '}{row.temp.state === 'value' ? row.temp.value + ' °C' : row.temp.state === 'empty' ? 'Empty' : 'Not recorded'}
                {' · Product: '}{row.product.state === 'value' ? row.product.value + ' °C' : row.product.state === 'empty' ? 'Empty' : 'Not recorded'}
                <ul>
                  {[['Temp', row.temp], ['Product', row.product]].map(([field, cell]) => (
                    <li key={String(field)}>{String(field)} history: {(cell as SessionCell).history.length} changes</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </section>
  );
}
