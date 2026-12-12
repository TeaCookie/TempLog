const SESSION_PLAINTEXT_BYTES = 64 * 1024;
const AES_KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const SESSION_UPLOAD_SIZE = SESSION_PLAINTEXT_BYTES + GCM_TAG_BYTES;
export const SESSION_PLAINTEXT_SIZE = SESSION_PLAINTEXT_BYTES;

/** One manager-specific RSA-OAEP wrap of a session key (envelope v2). */
export type SessionKeyWrap = {
  managerIdentityId: string;
  /** Compact uppercase SHA-256 fingerprint (64 hex chars) of the manager public key. */
  keyId: string;
  wrappedKey: string;
};

export type SessionKeyRecipient = {
  managerIdentityId: string;
  publicKeyPem: string;
  /** Optional expected fingerprint; verified against the PEM when present. */
  keyId?: string;
};

/** Legacy single-wrap envelope. Retained sessions keep decrypting during migration. */
export type EncryptedSessionV1 = {
  version: 1;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
};

/** Multi-manager envelope: one wrap per authorized manager identity. */
export type EncryptedSessionV2 = {
  version: 2;
  iv: string;
  ciphertext: string;
  wraps: SessionKeyWrap[];
};

export type EncryptedSession = EncryptedSessionV1 | EncryptedSessionV2;

export type WrapSelector = { managerIdentityId?: string; keyId?: string };

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function publicKeyBytesFromPem(publicKeyPem: string): Uint8Array<ArrayBuffer> {
  const base64 = publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) throw new Error('Invalid manager public key.');
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

function privateKeyBytesFromPem(privateKeyPem: string): Uint8Array<ArrayBuffer> {
  const base64 = privateKeyPem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) throw new Error('Invalid manager private key.');
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

/** SHA-256 fingerprint of a manager public key as compact uppercase hex (the v2 `keyId`). */
export async function getManagerKeyId(publicKeyPem: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', publicKeyBytesFromPem(publicKeyPem));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

async function importPublicKey(publicKeyPem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki', publicKeyBytesFromPem(publicKeyPem),
    // RSA-2048 keys are generated with RSA-OAEP/SHA-256; state the hash explicitly.
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'],
  );
}

async function importPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8', privateKeyBytesFromPem(privateKeyPem),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'],
  );
}

/** Wrap a raw session key for one manager public key (RSA-2048, RSA-OAEP with SHA-256). */
export async function wrapSessionKey(rawKey: Uint8Array<ArrayBuffer>, publicKeyPem: string): Promise<string> {
  const publicKey = await importPublicKey(publicKeyPem);
  const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, rawKey);
  return toBase64Url(new Uint8Array(wrapped));
}

/** Unwrap a raw session key with the matching manager private key. Throws on a wrong key. */
export async function unwrapSessionKey(wrappedKey: string, privateKeyPem: string): Promise<Uint8Array<ArrayBuffer>> {
  const privateKey = await importPrivateKey(privateKeyPem);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64Url(wrappedKey));
  return new Uint8Array(raw);
}

/** SHA-256 hash of a raw session key (compact uppercase hex), used by rewrap verification. */
export async function hashSessionKey(rawKey: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', rawKey);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function encodePayload(payload: unknown): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  if (json.byteLength + 4 > SESSION_PLAINTEXT_BYTES) {
    throw new Error('The session is too large to encrypt.');
  }
  const padded = new Uint8Array(SESSION_PLAINTEXT_BYTES);
  new DataView(padded.buffer).setUint32(0, json.byteLength);
  padded.set(json, 4);
  padded.set(crypto.getRandomValues(new Uint8Array(SESSION_PLAINTEXT_BYTES - json.byteLength - 4)), json.byteLength + 4);
  return padded;
}

function decodePayload(bytes: Uint8Array): unknown {
  if (bytes.byteLength !== SESSION_PLAINTEXT_BYTES) throw new Error('Invalid session payload size.');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (length < 2 || length > SESSION_PLAINTEXT_BYTES - 4) throw new Error('Invalid session payload length.');
  return JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
}

/**
 * Encrypt a payload as envelope v2: a fresh random AES-256-GCM session key wraps
 * independently for every recipient manager. The payload is the fixed 64 KiB
 * padded plaintext, so the ciphertext size matches v1.
 */
export async function encryptSession(payload: unknown, recipients: SessionKeyRecipient[]): Promise<EncryptedSessionV2> {
  if (!recipients.length) throw new Error('At least one manager recipient is required to encrypt a session.');
  const identityIds = new Set<string>();
  const keyIds = new Set<string>();
  const resolved: Array<SessionKeyRecipient & { keyId: string }> = [];
  for (const recipient of recipients) {
    if (!recipient.managerIdentityId) throw new Error('Each manager recipient requires a manager identity ID.');
    if (identityIds.has(recipient.managerIdentityId)) throw new Error('Duplicate manager recipient identity.');
    const keyId = await getManagerKeyId(recipient.publicKeyPem);
    if (recipient.keyId && recipient.keyId.replace(/[^A-Fa-f0-9]/g, '').toUpperCase() !== keyId) {
      throw new Error('Manager public key fingerprint does not match its key ID.');
    }
    if (keyIds.has(keyId)) throw new Error('Duplicate manager public key recipient.');
    identityIds.add(recipient.managerIdentityId);
    keyIds.add(keyId);
    resolved.push({ ...recipient, keyId });
  }
  const aesRaw = crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES));
  const aesKey = await crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encodePayload(payload));
  const wraps: SessionKeyWrap[] = [];
  for (const recipient of resolved) {
    wraps.push({
      managerIdentityId: recipient.managerIdentityId,
      keyId: recipient.keyId,
      wrappedKey: await wrapSessionKey(aesRaw, recipient.publicKeyPem),
    });
  }
  return { version: 2, iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)), wraps };
}

/** Select wraps from a v2 envelope for a manager; no selector means "try each wrap". */
export function selectWraps(envelope: EncryptedSessionV2, selector?: WrapSelector): SessionKeyWrap[] {
  if (!selector?.managerIdentityId && !selector?.keyId) return [...envelope.wraps];
  const wantedKeyId = selector.keyId?.replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
  return envelope.wraps.filter(wrap =>
    (!selector.managerIdentityId || wrap.managerIdentityId === selector.managerIdentityId) &&
    (!wantedKeyId || wrap.keyId.toUpperCase() === wantedKeyId));
}

/**
 * Unwrap the raw session key from any supported envelope with a manager private key.
 * For v2 the selector picks the manager's wrap; without one, wraps are tried in order
 * and a wrong manager key fails for every wrap.
 */
export async function unwrapEnvelopeSessionKey(
  envelope: EncryptedSession,
  privateKeyPem: string,
  selector?: WrapSelector,
): Promise<Uint8Array<ArrayBuffer>> {
  if (envelope.version === 1) return unwrapSessionKey(envelope.wrappedKey, privateKeyPem);
  if (envelope.version !== 2) throw new Error('Unsupported encrypted session version.');
  const wraps = selectWraps(envelope, selector);
  if (!wraps.length) throw new Error('No session key wrap matches this manager identity.');
  let lastError: unknown;
  for (const wrap of wraps) {
    try { return await unwrapSessionKey(wrap.wrappedKey, privateKeyPem); }
    catch (error) { lastError = error; }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not unwrap the session key with this manager key.');
}

/**
 * Build replacement wraps for a session key obtained from an existing envelope.
 * The payload ciphertext is untouched, so manager access changes never
 * decrypt/re-encrypt retained payloads.
 */
export async function rewrapEnvelopeSessionKey(
  envelope: EncryptedSession,
  privateKeyPem: string,
  targetRecipients: SessionKeyRecipient[],
  selector?: WrapSelector,
): Promise<{ rawKeyHash: string; wraps: SessionKeyWrap[] }> {
  if (!targetRecipients.length) throw new Error('At least one target manager recipient is required.');
  const rawKey = await unwrapEnvelopeSessionKey(envelope, privateKeyPem, selector);
  const wraps: SessionKeyWrap[] = [];
  const seen = new Set<string>();
  for (const recipient of targetRecipients) {
    if (!recipient.managerIdentityId || seen.has(recipient.managerIdentityId)) {
      throw new Error('Target recipients require distinct manager identity IDs.');
    }
    seen.add(recipient.managerIdentityId);
    const keyId = await getManagerKeyId(recipient.publicKeyPem);
    if (recipient.keyId && recipient.keyId.replace(/[^A-Fa-f0-9]/g, '').toUpperCase() !== keyId) {
      throw new Error('Manager public key fingerprint does not match its key ID.');
    }
    wraps.push({
      managerIdentityId: recipient.managerIdentityId,
      keyId,
      wrappedKey: await wrapSessionKey(rawKey, recipient.publicKeyPem),
    });
  }
  return { rawKeyHash: await hashSessionKey(rawKey), wraps };
}

/** Verify one wrap belongs to the holder of `privateKeyPem` and hashes to `expectedKeyHash`. */
export async function verifySessionKeyWrap(
  wrappedKey: string,
  privateKeyPem: string,
  expectedKeyHash: string,
): Promise<boolean> {
  try {
    const rawKey = await unwrapSessionKey(wrappedKey, privateKeyPem);
    return (await hashSessionKey(rawKey)) === expectedKeyHash.toUpperCase();
  } catch { return false; }
}

export async function decryptSession(
  envelope: EncryptedSession,
  privateKeyPem: string,
  selector?: WrapSelector,
): Promise<unknown> {
  const rawKey = await unwrapEnvelopeSessionKey(envelope, privateKeyPem, selector);
  const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(envelope.iv) }, aesKey, fromBase64Url(envelope.ciphertext));
  return decodePayload(new Uint8Array(plaintext));
}
