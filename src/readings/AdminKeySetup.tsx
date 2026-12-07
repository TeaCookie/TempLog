import React from 'react';
import { getApiToken } from '../auth';
import { AdminReadings } from './AdminReadings';

const KDF_ITERATIONS = 600_000;

type StoredAdminKey = {
  publicKeyPem: string;
  encryptedPrivateKey: string;
  salt: string;
  iv: string;
  kdfIterations: number;
};

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function pemFromBytes(bytes: ArrayBuffer, label: 'PUBLIC KEY' | 'PRIVATE KEY'): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const lines = base64.match(/.{1,64}/g)?.join('\n') ?? base64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function deriveWrappingKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: KDF_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function protectPrivateKey(privateKey: ArrayBuffer, passphrase: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await deriveWrappingKey(passphrase, salt);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, privateKey);
  return { encryptedPrivateKey: toBase64Url(new Uint8Array(encrypted)), salt: toBase64Url(salt), iv: toBase64Url(iv) };
}

async function unlockPrivateKey(key: StoredAdminKey, passphrase: string): Promise<string> {
  if (key.kdfIterations !== KDF_ITERATIONS) throw new Error('This key uses an unsupported protection format.');
  const wrappingKey = await deriveWrappingKey(passphrase, fromBase64Url(key.salt));
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(key.iv) },
    wrappingKey,
    fromBase64Url(key.encryptedPrivateKey),
  );
  return pemFromBytes(plaintext, 'PRIVATE KEY');
}

async function apiRequest(path: string, init?: RequestInit): Promise<Response> {
  const token = await getApiToken();
  if (!token) throw new Error('Your sign-in has expired.');
  return fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    cache: 'no-store',
  });
}

export function AdminKeySetup() {
  const [storedKey, setStoredKey] = React.useState<StoredAdminKey | null>(null);
  const [privateKeyPem, setPrivateKeyPem] = React.useState('');
  const [passphrase, setPassphrase] = React.useState('');
  const [confirmation, setConfirmation] = React.useState('');
  const [status, setStatus] = React.useState('Loading admin key status…');
  const [busy, setBusy] = React.useState(false);
  const [checkingKey, setCheckingKey] = React.useState(true);
  const [keyLoadFailed, setKeyLoadFailed] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void apiRequest('/api/readings/admin-key')
      .then(async (response) => {
        const result = await response.json() as { key?: StoredAdminKey | null; error?: string };
        if (!response.ok) throw new Error(result.error ?? 'Could not load admin key status.');
        if (!active) return;
        setStoredKey(result.key ?? null);
        setStatus(result.key ? 'Enter your admin key passphrase to unlock the dashboard.' : 'Create your admin encryption key.');
        setCheckingKey(false);
      })
      .catch((error: unknown) => {
        if (active) {
          setStatus(error instanceof Error ? error.message : 'Could not load admin key status.');
          setKeyLoadFailed(true);
          setCheckingKey(false);
        }
      });
    return () => { active = false; };
  }, []);

  async function setupKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passphrase.length < 12) { setStatus('Use a passphrase with at least 12 characters.'); return; }
    if (passphrase !== confirmation) { setStatus('The passphrases do not match.'); return; }
    setBusy(true);
    setStatus('Generating and protecting your admin key…');
    try {
      const pair = await crypto.subtle.generateKey(
        { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['encrypt', 'decrypt'],
      );
      const privateBytes = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
      const publicBytes = await crypto.subtle.exportKey('spki', pair.publicKey);
      const publicKeyPem = pemFromBytes(publicBytes, 'PUBLIC KEY');
      const protectedKey = await protectPrivateKey(privateBytes, passphrase);
      const response = await apiRequest('/api/readings/admin-key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicKeyPem, ...protectedKey, kdfIterations: KDF_ITERATIONS }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not save the admin key.');
      setStoredKey({ publicKeyPem, ...protectedKey, kdfIterations: KDF_ITERATIONS });
      setPrivateKeyPem(pemFromBytes(privateBytes, 'PRIVATE KEY'));
      setPassphrase('');
      setConfirmation('');
      setStatus('Admin key created and unlocked on this device.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not create the admin key.');
    } finally { setBusy(false); }
  }

  async function unlockKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!storedKey) return;
    setBusy(true);
    setStatus('Unlocking admin key…');
    try {
      const unlocked = await unlockPrivateKey(storedKey, passphrase);
      setPrivateKeyPem(unlocked);
      setPassphrase('');
      setStatus('Admin key unlocked on this device.');
    } catch {
      setStatus('Could not unlock the admin key. Check your passphrase and try again.');
    } finally { setBusy(false); }
  }

  function lockKey() {
    setPrivateKeyPem('');
    setStatus('Admin key locked.');
  }

  if (checkingKey || keyLoadFailed) {
    return (
      <section className="admin-key" aria-label="Admin key vault">
        <h2>Admin encryption key</h2>
        <p role="status">{status}</p>
      </section>
    );
  }

  if (privateKeyPem) {
    return (
      <section className="admin-key" aria-label="Admin key vault">
        <p role="status">{status}</p>
        <button type="button" onClick={lockKey}>Lock admin key</button>
        <AdminReadings privateKeyPem={privateKeyPem} />
      </section>
    );
  }

  return (
    <section className="admin-key" aria-labelledby="admin-key-title">
      <h2 id="admin-key-title">Admin encryption key</h2>
      <p>The private key is encrypted in your browser with a separate passphrase. Only the encrypted key and public key are stored on the server. Your login password does not protect or change this key.</p>
      {storedKey ? (
        <form onSubmit={(event) => void unlockKey(event)}>
          <label htmlFor="admin-key-passphrase">Admin key passphrase</label>
          <input id="admin-key-passphrase" type="password" autoComplete="current-password"
            value={passphrase} onChange={(event) => setPassphrase(event.target.value)} required />
          <button type="submit" disabled={busy}>{busy ? 'Unlocking…' : 'Unlock admin key'}</button>
        </form>
      ) : (
        <form onSubmit={(event) => void setupKey(event)}>
          <label htmlFor="admin-key-new-passphrase">Create a separate admin key passphrase</label>
          <input id="admin-key-new-passphrase" type="password" autoComplete="new-password"
            value={passphrase} onChange={(event) => setPassphrase(event.target.value)} minLength={12} required />
          <label htmlFor="admin-key-confirm-passphrase">Confirm passphrase</label>
          <input id="admin-key-confirm-passphrase" type="password" autoComplete="new-password"
            value={confirmation} onChange={(event) => setConfirmation(event.target.value)} minLength={12} required />
          <button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create admin key'}</button>
        </form>
      )}
      <p role="status">{status}</p>
    </section>
  );
}
