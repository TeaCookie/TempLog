import { constants, createVerify } from 'node:crypto';
import { normalizeKeyId } from './manager-identities.js';

/**
 * Owner-signed manager directory (#138): the designated owner signs the
 * canonical list of current manager keys (identity ID + fingerprint per
 * manager, monotonic version). Recorders pin the owner's signing-key
 * fingerprint once, out-of-band, then verify each published directory
 * against it — so adding/removing managers never again requires
 * gathering every manager's fingerprint. The client mirror of the
 * canonical form lives in src/readings/owner-directory.ts; the two must
 * produce byte-identical strings (tests on both sides pin the same
 * fixture).
 */

export type DirectoryManager = { managerIdentityId: string; keyId: string };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalManagerDirectory(version: number, managers: DirectoryManager[]): string {
  const sorted = [...managers]
    .map(manager => ({
      managerIdentityId: manager.managerIdentityId,
      keyId: manager.keyId.replace(/[^A-Fa-f0-9]/g, '').toUpperCase(),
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
    if (typeof managerIdentityId !== 'string' || !managerIdentityId) return null;
    const normalized = normalizeKeyId(keyId);
    if (!normalized) return null;
    managers.push({ managerIdentityId, keyId: normalized });
  }
  return { version: record.version, managers };
}

/** RSA-PSS (SHA-256, salt length = digest length) verification, matching WebCrypto `sign` with `saltLength: 32` on the client. */
export function verifyManagerDirectorySignature(publicKeyPem: string, canonicalDirectory: string, signatureBase64Url: string): boolean {
  try {
    const verify = createVerify('RSA-SHA256');
    verify.update(canonicalDirectory, 'utf8');
    return verify.verify(
      { key: publicKeyPem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
      Buffer.from(signatureBase64Url, 'base64url'),
    );
  } catch {
    return false;
  }
}
