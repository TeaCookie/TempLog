export const KEY_KDF_ITERATIONS = 600_000;

export type KeyEnvelope = {
  encryptedPrivateKey: string;
  salt: string;
  iv: string;
  kdfIterations: number;
};

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid key format.');
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function pemFromBytes(bytes: ArrayBuffer | Uint8Array, label: 'PUBLIC KEY' | 'PRIVATE KEY'): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g)?.join('\n') ?? base64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

export function privateKeyBytesFromPem(pem: string): Uint8Array<ArrayBuffer> {
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) throw new Error('Invalid private key.');
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

async function deriveWrappingKey(secret: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: KEY_KDF_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptPrivateKey(privateKey: Uint8Array<ArrayBuffer>, secret: string): Promise<KeyEnvelope> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await deriveWrappingKey(secret, salt);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, privateKey);
  return {
    encryptedPrivateKey: toBase64Url(new Uint8Array(encrypted)),
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    kdfIterations: KEY_KDF_ITERATIONS,
  };
}

async function decryptPrivateKey(envelope: KeyEnvelope, secret: string): Promise<Uint8Array<ArrayBuffer>> {
  if (envelope.kdfIterations !== KEY_KDF_ITERATIONS) throw new Error('Unsupported key protection format.');
  const wrappingKey = await deriveWrappingKey(secret, fromBase64Url(envelope.salt));
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(envelope.iv) },
    wrappingKey,
    fromBase64Url(envelope.encryptedPrivateKey),
  );
  return new Uint8Array(plaintext);
}

export function generateRecoveryKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function createPassphraseEnvelope(privateKeyPem: string, passphrase: string): Promise<KeyEnvelope> {
  return encryptPrivateKey(privateKeyBytesFromPem(privateKeyPem), passphrase);
}

export function createRecoveryEnvelope(privateKeyPem: string, recoveryKey: string): Promise<KeyEnvelope> {
  return encryptPrivateKey(privateKeyBytesFromPem(privateKeyPem), recoveryKey);
}

// Seam for #69/#74: this passphrase release point and the biometric release
// point in biometric-unlock.ts (`unlock`) both return the same private-key
// PEM. Callers verify the key pair and own the unlocked-key lifecycle, so a
// new proof or a lock timeout never changes what gets released here.
export async function unlockWithPassphrase(envelope: KeyEnvelope, passphrase: string): Promise<string> {
  return pemFromBytes(await decryptPrivateKey(envelope, passphrase), 'PRIVATE KEY');
}

export async function unlockWithRecoveryKey(envelope: KeyEnvelope, recoveryKey: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(recoveryKey)) throw new Error('Invalid recovery key.');
  return pemFromBytes(await decryptPrivateKey(envelope, recoveryKey), 'PRIVATE KEY');
}


/** @deprecated Singleton-era pin. Use MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY; read only to seed a re-verification prompt. */
export const ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY = 'templog.admin-public-key-fingerprint';

export function publicKeyBytesFromPem(pem: string): Uint8Array<ArrayBuffer> {
  const base64 = pem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) throw new Error('Invalid admin public key.');
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

export async function getPublicKeyFingerprint(publicKeyPem: string): Promise<string> {
  const publicKeyBytes = publicKeyBytesFromPem(publicKeyPem);
  const digest = await crypto.subtle.digest('SHA-256', publicKeyBytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
    .join('').toUpperCase();
  return hex.match(/.{1,4}/g)?.join(' ') ?? hex;
}

export function normalizeFingerprint(value: string): string {
  return value.replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
}

/** Compact key ID used in envelope v2 wraps: the fingerprint without grouping spaces. */
export async function getPublicKeyKeyId(publicKeyPem: string): Promise<string> {
  return normalizeFingerprint(await getPublicKeyFingerprint(publicKeyPem));
}

export type PinnedManagerKey = { managerIdentityId: string; keyId: string };

/**
 * Recorder pinning for the full current manager set (issue #69). The pinned value is a
 * JSON list of `{managerIdentityId, keyId}` so enrollment detects an added, removed, or
 * rotated manager key instead of trusting only the first downloaded key.
 */
export const MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY = 'templog.manager-public-key-fingerprints-v2';

export function parsePinnedManagerKeys(value: string | null): PinnedManagerKey[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const candidate = entry as Partial<PinnedManagerKey>;
      if (typeof candidate.managerIdentityId !== 'string' || typeof candidate.keyId !== 'string') return [];
      const keyId = normalizeFingerprint(candidate.keyId);
      return /^[A-F0-9]{64}$/.test(keyId) ? [{ managerIdentityId: candidate.managerIdentityId, keyId }] : [];
    });
  } catch { return []; }
}

export function serializePinnedManagerKeys(keys: PinnedManagerKey[]): string {
  const sorted = [...keys]
    .map(key => ({ managerIdentityId: key.managerIdentityId, keyId: normalizeFingerprint(key.keyId) }))
    .sort((a, b) => a.managerIdentityId.localeCompare(b.managerIdentityId));
  return JSON.stringify(sorted);
}

export function pinnedManagerKeysMatch(pinned: PinnedManagerKey[], current: PinnedManagerKey[]): boolean {
  const normalize = (keys: PinnedManagerKey[]) => serializePinnedManagerKeys(keys);
  return pinned.length > 0 && normalize(pinned) === normalize(current);
}

/**
 * True only when the fingerprints a recorder entered (obtained from their
 * manager out-of-band) match the full set computed from the downloaded
 * manager public keys: same values, order-insensitive, no extras, none
 * missing. The empty set never matches.
 */
export function fingerprintSetMatches(entered: string[], current: string[]): boolean {
  const enteredSet = new Set(entered.map(normalizeFingerprint));
  const currentSet = new Set(current.map(normalizeFingerprint));
  if (currentSet.size === 0 || enteredSet.size !== currentSet.size) return false;
  return [...currentSet].every(keyId => enteredSet.has(keyId));
}

/** Extract every 64-hex fingerprint from free text entered by a recorder. */
export function extractFingerprints(value: string): string[] {
  return (value.match(/[A-Fa-f0-9]{64}|(?:[A-Fa-f0-9]{4}[ :]?){16}/g) ?? [])
    .map(normalizeFingerprint)
    .filter((keyId, index, all) => /^[A-F0-9]{64}$/.test(keyId) && all.indexOf(keyId) === index);
}


export async function verifyAdminKeyPair(publicKeyPem: string, privateKeyPem: string): Promise<void> {
  try {
    const publicKeyDer = publicKeyBytesFromPem(publicKeyPem);
    const publicKey = await crypto.subtle.importKey(
      'spki', publicKeyDer, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'],
    );
    const privateKey = await crypto.subtle.importKey(
      'pkcs8', privateKeyBytesFromPem(privateKeyPem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'],
    );
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, challenge);
    const decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, encrypted));
    if (decrypted.length !== challenge.length || decrypted.some((byte, index) => byte !== challenge[index])) {
      throw new Error('Key-pair challenge mismatch.');
    }
  } catch {
    throw new Error('The admin public key does not match the unlocked private key. Do not share this fingerprint.');
  }
}
