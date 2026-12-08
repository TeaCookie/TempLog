import React from 'react';
import { getApiToken } from '../auth';

type EncryptedReading = { id: string; ciphertext: string };
type DecryptedReading = { id: string; state: 'value' | 'empty'; value?: number; recordedAt: string; row?: number; field?: 'temp' | 'product' };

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

type DecryptionResult = { readings: DecryptedReading[]; failedCount: number };

async function decryptReadings(privateKeyPem: string, encryptedReadings: EncryptedReading[]): Promise<DecryptionResult> {
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', pemToBytes(privateKeyPem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'],
  );

  const results = await Promise.all(encryptedReadings.map(async ({ id, ciphertext }) => {
    try {
      const plaintext = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64Url(ciphertext));
      const reading = JSON.parse(new TextDecoder().decode(plaintext)) as {
        state?: unknown; value?: unknown; recordedAt?: unknown; row?: unknown; field?: unknown;
      };
      const state = reading.state ?? 'value';
      if ((state !== 'value' && state !== 'empty') ||
        (state === 'value' && typeof reading.value !== 'number') ||
        (state === 'empty' && reading.value !== undefined) ||
        typeof reading.recordedAt !== 'string' ||
        Number.isNaN(Date.parse(reading.recordedAt)) ||
        (reading.row !== undefined && (!Number.isInteger(reading.row) || (reading.row as number) < 1 || (reading.row as number) > 50)) ||
        (reading.field !== undefined && reading.field !== 'temp' && reading.field !== 'product') ||
        ((reading.row === undefined) !== (reading.field === undefined))) {
        throw new Error('A stored reading has an invalid payload.');
      }
      return {
        id,
        state,
        ...(state === 'value' ? { value: reading.value as number } : {}),
        recordedAt: reading.recordedAt,
        ...(typeof reading.row === 'number' && (reading.field === 'temp' || reading.field === 'product')
          ? { row: reading.row, field: reading.field } : {}),
      } satisfies DecryptedReading;
    } catch {
      return null;
    }
  }));

  const decryptedReadings = results.filter((reading): reading is DecryptedReading => reading !== null);
  return { readings: decryptedReadings, failedCount: encryptedReadings.length - decryptedReadings.length };
}

export function AdminReadings({ privateKeyPem }: { privateKeyPem: string }) {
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
      const { readings: decryptedReadings, failedCount } = await decryptReadings(privateKeyPem, result.readings);
      setReadings(decryptedReadings);
      const count = decryptedReadings.length;
      if (result.readings.length === 0) {
        setStatus('No readings stored yet.');
      } else if (failedCount === 0) {
        setStatus(count + ' reading' + (count === 1 ? '' : 's') + ' loaded.');
      } else if (count === 0) {
        setStatus('Could not decrypt any of ' + result.readings.length + ' readings. The encrypted readings remain stored.');
      } else {
        setStatus(count + ' of ' + result.readings.length + ' readings loaded. ' +
          failedCount + ' could not be decrypted. The encrypted readings remain stored.');
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not decrypt stored readings.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="admin-readings" aria-labelledby="admin-readings-title">
      <h2 id="admin-readings-title">Admin readings</h2>
      <p>Readings are fetched as ciphertext and decrypted in this browser using your unlocked admin key. The private key is never sent to the server.</p>
      <button type="button" disabled={loading} onClick={() => void loadReadings()}>
        {loading ? 'Loading...' : 'Load readings'}
      </button>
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
              <output data-testid="decrypted-value">{reading.state === 'empty' ? 'Empty' : <>{reading.value} &deg;C</>}</output>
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
