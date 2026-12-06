import React from 'react';
import { getApiToken } from '../auth';

type EncryptedReading = { id: string; ciphertext: string };
type DecryptedReading = { id: string; value: number; recordedAt: string; row?: number; field?: 'temp' | 'product' };

function pemToBytes(pem: string): Uint8Array<ArrayBuffer> {
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function decryptReadings(privateKeyPem: string, readings: EncryptedReading[]): Promise<DecryptedReading[]> {
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', pemToBytes(privateKeyPem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'],
  );

  return Promise.all(readings.map(async ({ id, ciphertext }) => {
    const plaintext = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64Url(ciphertext));
    const reading = JSON.parse(new TextDecoder().decode(plaintext)) as {
      value?: unknown; recordedAt?: unknown; row?: unknown; field?: unknown;
    };
    if (typeof reading.value !== 'number' || typeof reading.recordedAt !== 'string' ||
      Number.isNaN(Date.parse(reading.recordedAt)) ||
      (reading.row !== undefined && (!Number.isInteger(reading.row) || (reading.row as number) < 1 || (reading.row as number) > 50)) ||
      (reading.field !== undefined && reading.field !== 'temp' && reading.field !== 'product') ||
      ((reading.row === undefined) !== (reading.field === undefined))) {
      throw new Error('A stored reading has an invalid payload.');
    }
    return {
      id,
      value: reading.value,
      recordedAt: reading.recordedAt,
      ...(typeof reading.row === 'number' && (reading.field === 'temp' || reading.field === 'product')
        ? { row: reading.row, field: reading.field } : {}),
    };
  }));
}

export function AdminReadings() {
  const [privateKey, setPrivateKey] = React.useState('');
  const [readings, setReadings] = React.useState<DecryptedReading[]>([]);
  const [status, setStatus] = React.useState('');
  const [loading, setLoading] = React.useState(false);

  async function loadReadings() {
    setLoading(true);
    setStatus('');
    setReadings([]);
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired.');
      const response = await fetch('/api/readings', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const result: { readings?: EncryptedReading[]; error?: string } = await response.json();
      if (!response.ok || !Array.isArray(result.readings)) {
        throw new Error(result.error ?? 'Could not load stored readings.');
      }
      const decryptedReadings = await decryptReadings(privateKey, result.readings);
      setReadings(decryptedReadings);
      const count = decryptedReadings.length;
      setStatus(count === 0 ? 'No readings stored yet.' : count + ' reading' + (count === 1 ? '' : 's') + ' loaded.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not decrypt stored readings.');
    } finally {
      setPrivateKey('');
      setLoading(false);
    }
  }

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin readings</h2>
      <p>Readings are fetched as ciphertext and decrypted in this browser. Your private key is not sent to the server.</p>
      <form onSubmit={(event) => { event.preventDefault(); void loadReadings(); }}>
        <label htmlFor="admin-private-key">Admin private key (PEM)</label>
        <textarea id="admin-private-key" autoComplete="off" spellCheck={false} required
          value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} />
        <button type="button" disabled={loading} onClick={() => void loadReadings()}>
          {loading ? 'Loading...' : 'Load readings'}
        </button>
      </form>
      <p role="status">{status}</p>
      {readings.length > 0 && (
        <ul aria-label="Decrypted readings">
          {readings.map((reading) => (
            <li key={reading.id}>
              {reading.row !== undefined && reading.field && (
                <span data-testid="decrypted-location">
                  {'Row ' + reading.row + ' · ' + (reading.field === 'temp' ? 'Temp' : 'Product') + ': '}
                </span>
              )}
              <output data-testid="decrypted-value">{reading.value} &deg;C</output>
              {' - '}
              <time data-testid="decrypted-recorded-at" dateTime={reading.recordedAt}>
                {new Date(reading.recordedAt).toLocaleString()}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
