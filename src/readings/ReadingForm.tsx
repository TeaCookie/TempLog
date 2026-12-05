import React from 'react';
import { adminPublicKey } from './adminPublicKey';

function pemToBytes(pem: string): Uint8Array<ArrayBuffer> {
  const base64 = pem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function encryptReading(value: number): Promise<string> {
  if (!adminPublicKey) throw new Error('The admin public key is not configured.');
  const key = await crypto.subtle.importKey(
    'spki', pemToBytes(adminPublicKey), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'],
  );
  const payload = JSON.stringify({ value, recordedAt: new Date().toISOString() });
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'RSA-OAEP' }, key, new TextEncoder().encode(payload),
  );
  return toBase64Url(new Uint8Array(ciphertext));
}

export function ReadingForm() {
  const [value, setValue] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [readingId, setReadingId] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  async function saveReading(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reading = Number(value);
    if (!value.trim() || !Number.isFinite(reading)) {
      setStatus('Enter a valid temperature.');
      setReadingId('');
      return;
    }

    setSaving(true);
    setStatus('');
    setReadingId('');
    try {
      const ciphertext = await encryptReading(reading);
      const response = await fetch('/api/readings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ciphertext }),
      });
      const result: { id?: string; error?: string } = await response.json();
      if (!response.ok || !result.id) throw new Error(result.error ?? 'Could not save reading');
      setValue('');
      setReadingId(result.id);
      setStatus('Reading saved.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save reading.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="reading-title">
      <h2 id="reading-title">Record a temperature</h2>
      <form onSubmit={saveReading}>
        <label htmlFor="reading-value">Reading in Celsius</label>
        <input id="reading-value" name="reading" type="number" step="0.1" inputMode="decimal"
          value={value} onChange={(event) => setValue(event.target.value)} required />
        <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save reading'}</button>
      </form>
      <p role="status" data-reading-id={readingId || undefined}>{status}</p>
    </section>
  );
}
