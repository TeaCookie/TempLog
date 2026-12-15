import {
  createPassphraseEnvelope,
  createRecoveryEnvelope,
  generateRecoveryKey,
  pemFromBytes,
  unlockWithRecoveryKey,
  type KeyEnvelope,
} from './admin-key-crypto';
import {
  getManagerKeyId,
  rewrapEnvelopeSessionKey,
  verifySessionKeyWrap,
  type SessionKeyRecipient,
} from './session-crypto';
import type { EncryptedSession } from './session-crypto';

/**
 * Offline operator side of exceptional owner recovery (issue #70, spec 7.2).
 * This module runs only in the operator's hands (never served as a recovery
 * endpoint): it holds the per-company master recovery key, which is never
 * written to the database or server configuration. The database stores only
 * the master-recovery envelope (the old owner's private key encrypted under
 * the master key, PBKDF2-SHA-256/600k as in spec 7.1) created at provisioning.
 * Unlocking it is the sole legitimate use of the master key, under the
 * advance agreement recorded at provisioning.
 *
 * Honest disclosure: during this procedure the operator technically can
 * access historical company data. This module never claims otherwise.
 */

export const MASTER_RECOVERY_DISCLOSURE_VERSION = 'master-recovery-v1';
export const MASTER_RECOVERY_AGREEMENT_TEXT =
  'Exceptional recovery agreement: if the company owner loses both the cryptographic passphrase and the personal recovery key, ' +
  'the platform operator may use the per-company offline master recovery key, physically held by the operator and never stored ' +
  'in the database or server configuration, to create a new owner identity and rewrap retained historical session keys. ' +
  'The owner understands and accepts that this technically gives the operator the capability to access historical company ' +
  'data during this exceptional recovery. This capability is not used for routine manager recovery, onboarding, or administration.';

export const SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type MasterRecoverySession = { id: string; envelope: EncryptedSession; hourSlot: string };

export type MasterRecoveryWraps = {
  sessionKeyHashes: Record<string, string>;
  retainedSessionIds: string[];
  expiredSessionIds: string[];
  stagedWraps: Array<{ sessionId: string; managerIdentityId: string; keyId: string; wrappedKey: string }>;
};

/** Generate a new high-entropy master recovery key (offline, operator-held). Same format as a personal recovery key. */
export function generateMasterRecoveryKey(): string {
  return generateRecoveryKey();
}

/** Encrypt a manager private key under the master recovery key for storage as an identity envelope. */
export function createMasterRecoveryEnvelope(privateKeyPem: string, masterKey: string): Promise<KeyEnvelope> {
  return createRecoveryEnvelope(privateKeyPem, masterKey);
}

/**
 * Create the master-recovery envelope for an existing, unlocked owner
 * identity during first-owner bootstrap (issue #123). The owner browser runs
 * this while the operator is present: the raw master key is a runtime value
 * held only by the operator and never persisted, bundled, or sent anywhere;
 * only the returned ciphertext envelope leaves the browser, via the operator
 * attach step (`attach-master` in server/provision-manager.ts).
 */
export function createMasterEnvelopeFromPrivateKey(privateKeyPem: string, masterKey: string): Promise<KeyEnvelope> {
  return createMasterRecoveryEnvelope(privateKeyPem, masterKey);
}

/**
 * Build the first owner's initial key material during company provisioning
 * (issue #123): a fresh RSA-2048 identity, the owner's passphrase envelope, a
 * new personal recovery key (returned once, for the owner to print), and the
 * master-recovery envelope under the per-company master recovery key (which
 * stays in operator custody offline). Same material shape as the exceptional
 * successor flow; named for the bootstrap entry point.
 */
export function createInitialOwnerKeyMaterial(options: {
  passphrase: string;
  masterKey: string;
}): ReturnType<typeof createSuccessorOwnerKeyMaterial> {
  return createSuccessorOwnerKeyMaterial(options);
}

/** Unlock a manager private key with the offline master recovery key. A wrong master key fails decryption. */
export function unlockWithMasterRecoveryKey(envelope: KeyEnvelope, masterKey: string): Promise<string> {
  return unlockWithRecoveryKey(envelope, masterKey);
}

function pemFromArrayBuffer(bytes: ArrayBuffer, label: 'PUBLIC KEY' | 'PRIVATE KEY'): string {
  return pemFromBytes(new Uint8Array(bytes), label);
}

/**
 * Build the successor owner's key material with the operator and owner
 * present: a fresh RSA-2048 identity, the owner's new passphrase envelope, a
 * new personal recovery key (returned once, for the owner), and a fresh
 * master-recovery envelope for future exceptional recoveries.
 */
export async function createSuccessorOwnerKeyMaterial(options: {
  passphrase: string;
  masterKey: string;
}): Promise<{
  publicKeyPem: string;
  privateKeyPem: string;
  keyId: string;
  personalRecoveryKey: string;
  passphraseEnvelope: KeyEnvelope;
  recoveryEnvelope: KeyEnvelope;
  masterRecoveryEnvelope: KeyEnvelope;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicKeyPem = pemFromArrayBuffer(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY');
  const privateKeyPem = pemFromArrayBuffer(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY');
  const personalRecoveryKey = generateRecoveryKey();
  const [passphraseEnvelope, recoveryEnvelope, masterRecoveryEnvelope] = await Promise.all([
    createPassphraseEnvelope(privateKeyPem, options.passphrase),
    createRecoveryEnvelope(privateKeyPem, personalRecoveryKey),
    createMasterRecoveryEnvelope(privateKeyPem, options.masterKey),
  ]);
  return {
    publicKeyPem,
    privateKeyPem,
    keyId: await getManagerKeyId(publicKeyPem),
    personalRecoveryKey,
    passphraseEnvelope,
    recoveryEnvelope,
    masterRecoveryEnvelope,
  };
}

export function isExpiredSession(hourSlot: string, now: Date = new Date(), retentionMs: number = SESSION_RETENTION_MS): boolean {
  const slotMs = new Date(hourSlot).getTime();
  if (!Number.isFinite(slotMs)) throw new Error('A valid session hour slot is required.');
  return slotMs < now.getTime() - retentionMs;
}

/**
 * Rewrap every retained historical session key for the successor owner and
 * the remaining authorized managers, using the master key to unlock the old
 * owner identity. Session payloads are never decrypted or re-encrypted.
 * Expired sessions are listed and skipped without touching their envelopes,
 * so they are not restored by this procedure. Throws when the master key
 * does not unlock the old owner envelope, producing no wraps.
 */
export async function buildMasterRecoveryWraps(options: {
  sessions: MasterRecoverySession[];
  masterKey: string;
  masterEnvelope: KeyEnvelope;
  oldOwnerManagerIdentityId: string;
  targetManagers: SessionKeyRecipient[];
  now?: Date;
  retentionMs?: number;
}): Promise<MasterRecoveryWraps> {
  if (!options.targetManagers.length) throw new Error('At least one target manager is required.');
  const now = options.now ?? new Date();
  const retained: MasterRecoverySession[] = [];
  const expiredSessionIds: string[] = [];
  for (const session of options.sessions) {
    if (isExpiredSession(session.hourSlot, now, options.retentionMs)) expiredSessionIds.push(session.id);
    else retained.push(session);
  }
  const oldOwnerPrivateKeyPem = await unlockWithMasterRecoveryKey(options.masterEnvelope, options.masterKey);
  const sessionKeyHashes: Record<string, string> = {};
  const stagedWraps: MasterRecoveryWraps['stagedWraps'] = [];
  for (const session of retained) {
    const { rawKeyHash, wraps } = await rewrapEnvelopeSessionKey(
      session.envelope,
      oldOwnerPrivateKeyPem,
      options.targetManagers,
      { managerIdentityId: options.oldOwnerManagerIdentityId },
    );
    sessionKeyHashes[session.id] = rawKeyHash;
    for (const wrap of wraps) stagedWraps.push({ sessionId: session.id, ...wrap });
  }
  return {
    sessionKeyHashes,
    retainedSessionIds: retained.map(session => session.id),
    expiredSessionIds,
    stagedWraps,
  };
}

/** Verify every staged wrap for one manager (typically the successor owner) unwraps to the expected raw-key hash. */
export async function verifyMasterRecoveryWrapsForManager(
  stagedWraps: MasterRecoveryWraps['stagedWraps'],
  options: { managerIdentityId: string; privateKeyPem: string; sessionKeyHashes: Record<string, string> },
): Promise<void> {
  const own = stagedWraps.filter(wrap => wrap.managerIdentityId === options.managerIdentityId);
  if (!own.length) throw new Error('No staged wraps found for this manager.');
  for (const wrap of own) {
    const expected = options.sessionKeyHashes[wrap.sessionId];
    if (!expected) throw new Error(`Missing expected session key hash for session ${wrap.sessionId}.`);
    if (!(await verifySessionKeyWrap(wrap.wrappedKey, options.privateKeyPem, expected))) {
      throw new Error(`Staged wrap for session ${wrap.sessionId} does not verify for this manager.`);
    }
  }
}
