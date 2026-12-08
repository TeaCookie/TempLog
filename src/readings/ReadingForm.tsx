import React from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  getPublicKeyFingerprint,
  normalizeFingerprint,
} from './admin-key-crypto';

type ReadingField = 'temp' | 'product';
type FocusedCell = { row: number; field: ReadingField };
type RecordedCell = { value: number; readingId: string };

const ROW_COUNT = 50;
const FIELDS: ReadingField[] = ['temp', 'product'];
let cachedAdminPublicKey: string | undefined;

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

async function encryptReading(value: number, cell: FocusedCell, adminPublicKey: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'spki', pemToBytes(adminPublicKey), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'],
  );
  const payload = JSON.stringify({
    value,
    recordedAt: new Date().toISOString(),
    row: cell.row + 1,
    field: cell.field,
  });
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'RSA-OAEP' }, key, new TextEncoder().encode(payload),
  );
  return toBase64Url(new Uint8Array(ciphertext));
}

function fieldIndex(field: ReadingField): number {
  return FIELDS.indexOf(field);
}

function cellAt(index: number): FocusedCell {
  const bounded = Math.max(0, Math.min(ROW_COUNT * FIELDS.length - 1, index));
  return { row: Math.floor(bounded / FIELDS.length), field: FIELDS[bounded % FIELDS.length] };
}

type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

export function ReadingForm({ requireKeyVerification = false }: { requireKeyVerification?: boolean }) {
  const [cells, setCells] = React.useState<Array<Partial<Record<ReadingField, RecordedCell>>>>(
    () => Array.from({ length: ROW_COUNT }, () => ({})),
  );
  const [focused, setFocused] = React.useState<FocusedCell>({ row: 0, field: 'temp' });
  const [value, setValue] = React.useState('');
  const [negative, setNegative] = React.useState(true);
  const [status, setStatus] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [adminPublicKey, setAdminPublicKey] = React.useState('');
  const [keyFingerprint, setKeyFingerprint] = React.useState('');
  const [fingerprintEntry, setFingerprintEntry] = React.useState('');
  const [keyTrustStatus, setKeyTrustStatus] = React.useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = React.useState('');

  React.useEffect(() => {
    if (!requireKeyVerification) return;
    let active = true;
    void (async () => {
      try {
        const token = await getApiToken();
        if (!token) throw new Error('Sign-in is required to verify the manager key.');
        const response = await fetch('/api/readings/public-key', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const result = await response.json() as { publicKeyPem?: string; error?: string };
        if (!response.ok || !result.publicKeyPem) {
          throw new Error(result.error ?? 'The manager encryption key is not available.');
        }
        const fingerprint = await getPublicKeyFingerprint(result.publicKeyPem);
        if (!active) return;
        setAdminPublicKey(result.publicKeyPem);
        setKeyFingerprint(fingerprint);
        const pinnedFingerprint = localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        if (pinnedFingerprint) {
          if (normalizeFingerprint(pinnedFingerprint) === normalizeFingerprint(fingerprint)) {
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device has already verified the manager public key.');
          } else {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The downloaded key differs from the key previously trusted on this device. Stop and confirm the new fingerprint with the manager before continuing.');
          }
        } else {
          setKeyTrustStatus('unverified');
          setKeyTrustMessage('Compare this fingerprint with the one shown on the manager dashboard before trusting this device.');
        }
      } catch (error) {
        if (!active) return;
        setKeyTrustStatus('error');
        setKeyTrustMessage(error instanceof Error ? error.message : 'Could not verify the manager public key.');
      }
    })();
    return () => { active = false; };
  }, [requireKeyVerification]);

  function verifyAdminPublicKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = normalizeFingerprint(fingerprintEntry);
    if (entered.length !== 64 || entered !== normalizeFingerprint(keyFingerprint)) {
      setKeyTrustMessage('The fingerprints do not match. Check the value on the manager dashboard and try again.');
      return;
    }
    try {
      localStorage.setItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY, entered);
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('Manager public key verified and saved on this device.');
      setFingerprintEntry('');
    } catch {
      setKeyTrustStatus('error');
      setKeyTrustMessage('This browser could not save the verified fingerprint. Enable site storage before recording.');
    }
  }

  function focusCell(next: FocusedCell) {
    const recorded = cells[next.row][next.field];
    setFocused(next);
    setValue(recorded ? String(Math.abs(recorded.value)) : '');
    if (recorded) setNegative(recorded.value < 0);
    setStatus('');
  }

  function moveFocus(rowDelta: number, fieldDelta: number) {
    const index = focused.row * FIELDS.length + fieldIndex(focused.field);
    focusCell(cellAt(index + rowDelta * FIELDS.length + fieldDelta));
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (saving) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    };
    const movement = moves[event.key];
    if (movement) {
      event.preventDefault();
      moveFocus(...movement);
    }
  }

  function enterDigit(digit: string) {
    setValue((current) => digit === '.' && current.includes('.') ? current : current + digit);
    setStatus('');
  }

  async function saveReading() {
    const cell = focused;
    const entered = value.trim();
    const reading = Number(entered) * (negative ? -1 : 1);
    if (!entered || !Number.isFinite(reading)) {
      setStatus('Enter a valid temperature.');
      return;
    }

    setSaving(true);
    setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to submit a reading.');
      let publicKeyToUse = cachedAdminPublicKey;
      if (requireKeyVerification) {
        if (keyTrustStatus !== 'trusted' || !adminPublicKey) {
          throw new Error('Verify the manager public key fingerprint before recording.');
        }
        publicKeyToUse = adminPublicKey;
      } else if (!publicKeyToUse) {
        const keyResponse = await fetch('/api/readings/public-key', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const keyResult = await keyResponse.json() as { publicKeyPem?: string; error?: string };
        if (!keyResponse.ok || !keyResult.publicKeyPem) {
          throw new Error(keyResult.error ?? 'The manager encryption key is not available.');
        }
        publicKeyToUse = keyResult.publicKeyPem;
        cachedAdminPublicKey = publicKeyToUse;
      }
      const ciphertext = await encryptReading(reading, cell, publicKeyToUse!);
      const response = await fetch('/api/readings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ciphertext }),
      });
      const result: { id?: string; error?: string } = await response.json();
      if (!response.ok || !result.id) throw new Error(result.error ?? 'Could not save reading');

      setCells((current) => current.map((row, index) => index === cell.row
        ? { ...row, [cell.field]: { value: reading, readingId: result.id! } }
        : row));
      setValue('');
      const index = cell.row * FIELDS.length + fieldIndex(cell.field);
      if (index < ROW_COUNT * FIELDS.length - 1) {
        setFocused(cellAt(index + 1));
        setStatus('Reading saved. Next cell selected.');
      } else {
        setStatus('Reading saved. All 50 rows are complete.');
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save reading.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="recorder" aria-labelledby="reading-title" onKeyDown={handleKeyDown}>
      <h2 id="reading-title">Record a session</h2>
      {requireKeyVerification && (
        <section className="key-verification" aria-label="Admin public key verification">
          <h3>Verify manager encryption key</h3>
          {keyFingerprint && (
            <>
              <p>Compare this SHA-256 fingerprint with the value shown on the manager dashboard. Only continue when every character matches.</p>
              <code aria-label="Downloaded admin public key fingerprint">{keyFingerprint}</code>
            </>
          )}
          {keyTrustStatus === 'changed' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'error' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'trusted' ? (
            <p role="status">{keyTrustMessage}</p>
          ) : keyTrustStatus !== 'error' && keyFingerprint ? (
            <form onSubmit={verifyAdminPublicKey}>
              <label htmlFor="admin-public-key-fingerprint">Fingerprint shown on manager dashboard</label>
              <input id="admin-public-key-fingerprint" autoComplete="off" spellCheck={false}
                value={fingerprintEntry} onChange={(event) => setFingerprintEntry(event.target.value)} required />
              <button type="submit">{keyTrustStatus === 'changed' ? 'Verify changed key' : 'Verify fingerprint'}</button>
              {keyTrustStatus === 'unverified' && keyTrustMessage && <p role="status">{keyTrustMessage}</p>}
            </form>
          ) : keyTrustStatus === 'loading' ? (
            <p role="status">Loading manager public key…</p>
          ) : null}
        </section>
      )}
      <div className="recorder-table-wrap">
        <table className="recorder-table" aria-label="50 numbered temperature rows">
          <thead>
            <tr><th scope="col">#</th><th scope="col">Temp</th><th scope="col">Product</th></tr>
          </thead>
          <tbody>
            {cells.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th scope="row">{rowIndex + 1}</th>
                {FIELDS.map((field) => {
                  const selected = focused.row === rowIndex && focused.field === field;
                  const recorded = row[field];
                  return (
                    <td key={field}>
                      <button
                        type="button"
                        disabled={saving}
                        className={'recorder-cell' + (selected ? ' is-focused' : '')}
                        aria-label={'Row ' + (rowIndex + 1) + ' ' + (field === 'temp' ? 'temperature' : 'product') + (recorded ? ': ' + recorded.value + ' degrees' : ': empty')}
                        aria-pressed={selected}
                        onClick={() => focusCell({ row: rowIndex, field })}
                      >
                        {recorded ? recorded.value.toFixed(1) + '°' : '—'}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="recorder-controls" aria-label="Reading controls">
        <p className="focused-cell">{'Row ' + (focused.row + 1) + ' · ' + (focused.field === 'temp' ? 'Temp' : 'Product')}</p>
        <output className="numpad-display" aria-label="Temperature entry">{value || '0.0'}</output>
        <button type="button" className="sign-toggle" disabled={saving} aria-pressed={negative} onClick={() => setNegative((current) => !current)}>
          {'Negative: ' + (negative ? 'On' : 'Off')}
        </button>
        <div className="numpad" aria-label="Number pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((key) => (
            <button key={key} type="button" disabled={saving} aria-label={key === '⌫' ? 'Backspace' : key}
              onClick={() => key === '⌫' ? setValue((current) => current.slice(0, -1)) : enterDigit(key)}>
              {key}
            </button>
          ))}
        </div>
        <div className="recorder-actions">
          <button type="button" disabled={saving} onClick={() => moveFocus(0, -1)} aria-label="Previous cell">←</button>
          <button type="button" disabled={saving} onClick={() => moveFocus(-1, 0)} aria-label="Previous row">↑</button>
          <button type="button" disabled={saving} onClick={() => moveFocus(1, 0)} aria-label="Next row">↓</button>
          <button type="button" disabled={saving} onClick={() => moveFocus(0, 1)} aria-label="Next cell">→</button>
          <button type="button" disabled={saving} onClick={() => setValue('')}>Clear</button>
          <button type="button" disabled={saving || (requireKeyVerification && keyTrustStatus !== 'trusted')}
            onClick={() => void saveReading()}>{saving ? 'Saving…' : 'Save & next'}</button>
        </div>
        <p role="status">{status}</p>
      </div>
    </section>
  );
}
