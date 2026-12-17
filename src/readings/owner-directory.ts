import {
  getPublicKeyFingerprint,
  normalizeFingerprint,
  pemFromBytes,
  privateKeyBytesFromPem,
  publicKeyBytesFromPem,
} from './admin-key-crypto';

/**
 * Owner-signed manager directory, client side (#138). The designated
 * owner signs the canonical list of current manager keys with a
 * separate RSA-PSS signing key; recorders pin that signing key's
 * fingerprint once (out-of-band / QR) and then verify every published
 * directory against it, instead of gathering each manager's
 * fingerprint. The canonical form must byte-match the server mirror in
 * `server/owner-directory.ts` (both sides pin the same fixture).
 */

export type DirectoryManager = { managerIdentityId: string; keyId: string };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalManagerDirectory(version: number, managers: DirectoryManager[]): string {
  const sorted = [...managers]
    .map(manager => ({
      managerIdentityId: manager.managerIdentityId,
      keyId: normalizeFingerprint(manager.keyId),
    }))
    .sort((a, b) => compareStrings(a.managerIdentityId, b.managerIdentityId));
  return JSON.stringify({ version, managers: sorted });
}

export function parseManagerDirectory(directory: string): { version: number; managers: DirectoryManager[] } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(directory); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as { version?: unknown; managers?: unknown };
  if (typeof record.version !== 'number' || !Number.isInteger(record.version) || record.version < 1) return null;
  if (!Array.isArray(record.managers) || record.managers.length === 0) return null;
  const managers: DirectoryManager[] = [];
  for (const entry of record.managers) {
    if (!entry || typeof entry !== 'object') return null;
    const { managerIdentityId, keyId } = entry as { managerIdentityId?: unknown; keyId?: unknown };
    if (typeof managerIdentityId !== 'string' || !managerIdentityId || typeof keyId !== 'string') return null;
    const normalized = normalizeFingerprint(keyId);
    if (!/^[A-F0-9]{64}$/.test(normalized)) return null;
    managers.push({ managerIdentityId, keyId: normalized });
  }
  return { version: record.version, managers };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function generateSigningKeyPair(): Promise<{ publicKeyPem: string; privateKeyPem: string; keyId: string }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const publicKeyPem = pemFromBytes(new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey)), 'PUBLIC KEY');
  const privateKeyPem = pemFromBytes(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)), 'PRIVATE KEY');
  const keyId = normalizeFingerprint(await getPublicKeyFingerprint(publicKeyPem));
  return { publicKeyPem, privateKeyPem, keyId };
}

export async function signManagerDirectory(privateKeyPem: string, canonicalDirectory: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    privateKeyBytesFromPem(privateKeyPem),
    { name: 'RSA-PSS', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 },
    key,
    new TextEncoder().encode(canonicalDirectory),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

export async function verifyManagerDirectory(
  publicKeyPem: string,
  canonicalDirectory: string,
  signatureBase64Url: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      publicKeyBytesFromPem(publicKeyPem),
      { name: 'RSA-PSS', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'RSA-PSS', saltLength: 32 },
      key,
      base64UrlToBytes(signatureBase64Url),
      new TextEncoder().encode(canonicalDirectory),
    );
  } catch {
    return false;
  }
}
