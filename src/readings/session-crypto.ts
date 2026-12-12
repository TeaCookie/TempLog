const SESSION_PLAINTEXT_BYTES = 64 * 1024;
const AES_KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const SESSION_UPLOAD_SIZE = SESSION_PLAINTEXT_BYTES + GCM_TAG_BYTES;
export const SESSION_PLAINTEXT_SIZE = SESSION_PLAINTEXT_BYTES;

export type EncryptedSession = {
  version: 1;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
};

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

export async function encryptSession(payload: unknown, publicKeyPem: string): Promise<EncryptedSession> {
  const publicKeyBytes = Uint8Array.from(atob(publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '')), c => c.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey('spki', publicKeyBytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const aesRaw = crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES));
  const aesKey = await crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encodePayload(payload));
  const wrappedKey = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, aesRaw);
  return { version: 1, wrappedKey: toBase64Url(new Uint8Array(wrappedKey)), iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptSession(envelope: EncryptedSession, privateKeyPem: string): Promise<unknown> {
  if (envelope.version !== 1) throw new Error('Unsupported encrypted session version.');
  const privateKeyBytes = Uint8Array.from(atob(privateKeyPem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')), c => c.charCodeAt(0));
  const privateKey = await crypto.subtle.importKey('pkcs8', privateKeyBytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
  const rawKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64Url(envelope.wrappedKey));
  const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(envelope.iv) }, aesKey, fromBase64Url(envelope.ciphertext));
  return decodePayload(new Uint8Array(plaintext));
}
