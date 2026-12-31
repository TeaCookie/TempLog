import React from 'react';
import { getApiToken } from '../auth';
import {
  createPassphraseEnvelope,
  createRecoveryEnvelope,
  getPublicKeyFingerprint,
  generateRecoveryKey,
  pemFromBytes,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  verifyAdminKeyPair,
  type KeyEnvelope,
} from './admin-key-crypto';
import {
  BiometricUnlockError,
  createBiometricUnlock,
  createBrowserBiometricDeviceStorage,
  createWebAuthnAuthenticator,
  type BiometricDeviceState,
} from './biometric-unlock';
import { UnlockSession } from './unlock-session';
import { createBrowserBackgroundDecryption } from '../push/background-decryption';
import {
  MIN_PASSPHRASE_LENGTH,
  assessPassphrase,
  backoffRemainingMs,
  defaultBackoffStorage,
  readBackoffState,
  recordFailedUnlock,
  resetUnlockBackoff,
} from './unlock-attempts';
import { MASTER_RECOVERY_AGREEMENT_TEXT, createMasterEnvelopeFromPrivateKey } from './master-recovery';
import QRCode from 'qrcode';
import {
  canonicalManagerDirectory,
  generateSigningKeyPair,
  signManagerDirectory,
} from './owner-directory';
import {
  runRewrapOperation,
  verifyOwnRewrapWraps,
  type RewrapApi,
  type RewrapOperationSummary,
} from './rewrap-client';
import type { EncryptedSession } from './session-crypto';

function FingerprintQr({ value }: { value: string }) {
  const [src, setSrc] = React.useState('');
  React.useEffect(() => {
    let active = true;
    void QRCode.toDataURL(value, { width: 220, margin: 2 })
      .then((url) => { if (active) setSrc(url); })
      .catch(() => { if (active) setSrc(''); });
    return () => { active = false; };
  }, [value]);
  return src ? <img className="fingerprint-qr" src={src} alt="QR code encoding this fingerprint" width={180} height={180} /> : null;
}

function AdminPublicKeyFingerprint({ publicKeyPem, showQr = false }: { publicKeyPem: string; showQr?: boolean }) {
  const [fingerprint, setFingerprint] = React.useState('');
  React.useEffect(() => {
    let active = true;
    void getPublicKeyFingerprint(publicKeyPem)
      .then((value) => { if (active) setFingerprint(value); })
      .catch(() => { if (active) setFingerprint('Could not calculate fingerprint.'); });
    return () => { active = false; };
  }, [publicKeyPem]);
  const compact = fingerprint.replace(/ /g, '');
  return (
    <div className="key-fingerprint">
      {showQr ? (
        <p>Share this owner signing fingerprint with each recorder once through a separate trusted channel &mdash; in person, on a printed sheet, or the QR code below, never only through TempLog itself. Each recorder pins it on their device; after that, manager changes verify automatically against your signed directory.</p>
      ) : (
        <p>This is the fingerprint of your manager encryption key (the public key readings are encrypted to; your private key does the decrypting). Recorders normally verify the owner-signed manager directory instead of collecting these. This value is used when no directory is published yet (legacy full-set verification) and to identify this key in support and rewrap screens. Share it only through a separate trusted channel &mdash; in person or on a printed sheet &mdash; never only through TempLog itself.</p>
      )}
      <code aria-label="Admin public key fingerprint">{fingerprint || 'Calculating fingerprint…'}</code>
      {showQr && /^[A-F0-9]{64}$/.test(compact) && <FingerprintQr value={compact} />}
    </div>
  );
}

type StoredAdminKey = KeyEnvelope & {
  managerIdentityId?: string;
  keyId?: string;
  isOwner?: boolean;
  publicKeyPem: string;
  recoveryEncryptedPrivateKey?: string | null;
  recoverySalt?: string | null;
  recoveryIv?: string | null;
  recoveryKdfIterations?: number | null;
};

async function apiRequest(path: string, init?: RequestInit): Promise<Response> {
  const token = await getApiToken();
  if (!token) throw new Error('Your sign-in has expired.');
  return fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    cache: 'no-store',
  });
}

function jsonBody(value: unknown): RequestInit {
  return { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

function backoffKeyFor(key: StoredAdminKey | null): string {
  return key?.managerIdentityId ?? 'current-admin-key';
}

async function requireSuccess(response: Response, fallback: string): Promise<void> {
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? fallback);
}

/** True when an envelope v2 already carries a wrap for this manager identity (v1 legacy envelopes never do). */
function envelopeHasWrapFor(envelope: EncryptedSession, managerIdentityId: string): boolean {
  const wraps = (envelope as { wraps?: Array<{ managerIdentityId?: string }> }).wraps;
  return Array.isArray(wraps) && wraps.some(wrap => wrap.managerIdentityId === managerIdentityId);
}

/**
 * Everything the unlocked manager shell needs from the key vault: the
 * decrypted private key for the manager tools, the lock action, and
 * the key-management markup rendered on the Key & security page.
 * (Unit types live inside layout versions since #168; there is no
 * separate shared unit-types config to hand down.)
 */
export type AdminKeyContext = {
  privateKeyPem: string;
  managerIdentityId?: string;
  /** Issue #188: designated-owner flag for owner-only controls (e.g. the migration rewrap button in AdminReadings). */
  isOwner?: boolean;
  onLock: () => void;
  keyPage: React.ReactNode;
  /** Issue #144: sign and publish the next manager-directory version (owner only; no-op without the signing key). */
  onManagerDirectoryChanged?: () => Promise<void>;
};

export function AdminKeySetup({ children }: { children?: (context: AdminKeyContext) => React.ReactNode }) {
  const [storedKey, setStoredKey] = React.useState<StoredAdminKey | null>(null);
  const [privateKeyPem, setPrivateKeyPem] = React.useState('');
  const [passphrase, setPassphrase] = React.useState('');
  const [confirmation, setConfirmation] = React.useState('');
  const [recoveryInput, setRecoveryInput] = React.useState('');
  const [newPassphrase, setNewPassphrase] = React.useState('');
  const [newConfirmation, setNewConfirmation] = React.useState('');
  const [showRecovery, setShowRecovery] = React.useState(false);
  const [recoveryKeyToPrint, setRecoveryKeyToPrint] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState('Loading admin key status…');
  const [busy, setBusy] = React.useState(false);
  const [checkingKey, setCheckingKey] = React.useState(true);
  const [keyLoadFailed, setKeyLoadFailed] = React.useState(false);
  const [biometricState, setBiometricState] = React.useState<BiometricDeviceState | null>(null);
  const [backgroundEnrolled, setBackgroundEnrolled] = React.useState<boolean | null>(null);
  // Designated-owner designation comes from GET /api/auth/me (provider-
  // provisioned in app_users; managers cannot appoint managers). Only the
  // owner sees the bootstrap disclosure and master-envelope handoff below.
  const [isOwner, setIsOwner] = React.useState(false);
  const [masterKeyInput, setMasterKeyInput] = React.useState('');
  // Owner signing key + signed manager directory (#138): the signing
  // private key is decrypted at passphrase unlock (same passphrase as
  // the admin key) and held only for this unlocked session.
  const [signingRecord, setSigningRecord] = React.useState<{ publicKeyPem: string; keyId: string } | null>(null);
  const [signingPrivateKeyPem, setSigningPrivateKeyPem] = React.useState('');
  const [signingStatus, setSigningStatus] = React.useState('');
  const [directoryVersion, setDirectoryVersion] = React.useState<number | null>(null);

  const backgroundDecryption = React.useMemo(() => createBrowserBackgroundDecryption(), []);

  React.useEffect(() => {
    let active = true;
    void backgroundDecryption.isEnrolled()
      .then((enrolled) => { if (active) setBackgroundEnrolled(enrolled); })
      .catch(() => { if (active) setBackgroundEnrolled(false); });
    return () => { active = false; };
  }, [backgroundDecryption]);

  // Per-device biometric unlock (#11). The browser authenticator/storage are
  // created once; enrollment lives only in this browser profile on this device.
  const biometricUnlock = React.useMemo(
    () => createBiometricUnlock({
      authenticator: createWebAuthnAuthenticator(),
      storage: createBrowserBiometricDeviceStorage(),
    }),
    [],
  );

  React.useEffect(() => {
    let active = true;
    void biometricUnlock.getState()
      .then((state) => { if (active) setBiometricState(state); })
      .catch(() => { if (active) setBiometricState({ kind: 'unsupported' }); });
    return () => { active = false; };
  }, [biometricUnlock]);

  const [nowMs, setNowMs] = React.useState(() => Date.now());

  const backoffStorage = React.useMemo(() => defaultBackoffStorage(), []);
  // Single cryptographic-unlock lifecycle (issue #74, spec 6.3): passphrase
  // unlock today and biometric unlock (#11) both funnel through
  // acceptUnlockedPrivateKey below. Locking here never signs the account
  // session out; it only drops key material and unmounts decrypted readings.
  const unlockSessionRef = React.useRef<UnlockSession | null>(null);
  if (unlockSessionRef.current === null) {
    unlockSessionRef.current = new UnlockSession({
      onLock: (reason) => {
        setPrivateKeyPem('');
        setSigningPrivateKeyPem('');
        setStatus(reason === 'manual'
          ? 'Admin key locked.'
          : 'Admin key locked after inactivity. Enter your passphrase to unlock again.');
      },
    });
  }
  const unlockSession = unlockSessionRef.current;

  const backoffRemaining = backoffRemainingMs(
    readBackoffState(backoffStorage, backoffKeyFor(storedKey)),
    nowMs,
  );

  // Refresh the backoff countdown while a wait is active.
  React.useEffect(() => {
    if (backoffRemaining <= 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [backoffRemaining > 0]);

  // While unlocked: user activity defers the 15-minute idle lock (never the
  // 8-hour absolute lock), and a periodic check locks even without activity.
  // Tab switch / focus loss alone deliberately does not lock; becoming
  // visible again only re-checks the time-based limits.
  React.useEffect(() => {
    if (!privateKeyPem) return;
    const recordActivity = () => { unlockSession.recordActivity(); };
    const onVisibilityChange = () => { unlockSession.onVisibilityChange(document.hidden); };
    window.addEventListener('pointerdown', recordActivity);
    window.addEventListener('keydown', recordActivity);
    window.addEventListener('touchstart', recordActivity, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    unlockSession.checkExpiry();
    const timer = window.setInterval(() => { unlockSession.checkExpiry(); }, 5000);
    return () => {
      window.removeEventListener('pointerdown', recordActivity);
      window.removeEventListener('keydown', recordActivity);
      window.removeEventListener('touchstart', recordActivity);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(timer);
    };
  }, [privateKeyPem, unlockSession]);

  React.useEffect(() => {
    let active = true;
    void apiRequest('/api/auth/me')
      .then(async (response) => {
        if (!response.ok) return;
        const result = await response.json() as { user?: { isOwner?: boolean } };
        if (active) setIsOwner(result.user?.isOwner === true);
      })
      .catch(() => { /* Owner-only panels stay hidden when status is unavailable. */ });
    return () => { active = false; };
  }, []);

  React.useEffect(() => {
    let active = true;
    void apiRequest('/api/readings/manager-identity')
      .then(async (response) => {
        const result = await response.json() as { identity?: StoredAdminKey | null; error?: string };
        if (!response.ok) throw new Error(result.error ?? 'Could not load admin key status.');
        if (!active) return;
        setStoredKey(result.identity ?? null);
        setStatus(result.identity ? 'Enter your admin key passphrase to unlock the dashboard.' : 'Create your admin encryption key.');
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
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) { setStatus(`Use a passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters.`); return; }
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
      const privatePem = pemFromBytes(privateBytes, 'PRIVATE KEY');
      const publicKeyPem = pemFromBytes(publicBytes, 'PUBLIC KEY');
      const passphraseEnvelope = await createPassphraseEnvelope(privatePem, passphrase);
      const recoveryKey = generateRecoveryKey();
      const recoveryEnvelope = await createRecoveryEnvelope(privatePem, recoveryKey);
      const response = await apiRequest('/api/readings/manager-identity', jsonBody({
        publicKeyPem,
        ...passphraseEnvelope,
        recoveryEncryptedPrivateKey: recoveryEnvelope.encryptedPrivateKey,
        recoverySalt: recoveryEnvelope.salt,
        recoveryIv: recoveryEnvelope.iv,
        recoveryKdfIterations: recoveryEnvelope.kdfIterations,
      }));
      const created = await response.json() as { identity?: StoredAdminKey; error?: string };
      if (!response.ok) throw new Error(created.error ?? 'Could not save the admin key.');
      setStoredKey(created.identity ?? {
        publicKeyPem,
        ...passphraseEnvelope,
        recoveryEncryptedPrivateKey: recoveryEnvelope.encryptedPrivateKey,
        recoverySalt: recoveryEnvelope.salt,
        recoveryIv: recoveryEnvelope.iv,
        recoveryKdfIterations: recoveryEnvelope.kdfIterations,
      });
      resetUnlockBackoff(backoffStorage, created.identity?.managerIdentityId ?? 'current-admin-key');
      // Owner bootstrap (#138): generate the signing keypair alongside the
      // admin key, wrapped with the admin-key-derived secret. Best-effort:
      // the signing panel's create button remains the fallback.
      if (isOwner) {
        try {
          const signingPair = await generateSigningKeyPair();
          const signingEnvelope = await createPassphraseEnvelope(signingPair.privateKeyPem, btoa(privatePem));
          const signingResponse = await apiRequest('/api/readings/owner-signing-key', jsonBody({
            publicKeyPem: signingPair.publicKeyPem, keyId: signingPair.keyId, ...signingEnvelope,
          }));
          if (signingResponse.ok) {
            setSigningRecord({ publicKeyPem: signingPair.publicKeyPem, keyId: signingPair.keyId });
            setSigningPrivateKeyPem(signingPair.privateKeyPem);
          }
        } catch { /* signing panel create button remains available */ }
      }
      // storedKey state is still null in this closure on first setup, so
      // pass the just-created public key explicitly (see accept below).
      // Await pair verification so the recovery-key print screen only
      // follows a proven unlock.
      await acceptUnlockedPrivateKey(privatePem, publicKeyPem, undefined, created.identity?.managerIdentityId);
      setRecoveryKeyToPrint(recoveryKey);
      setPassphrase('');
      setConfirmation('');
      setStatus('Admin key created and unlocked on this device.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not create the admin key.');
    } finally { setBusy(false); }
  }

  // Seam for #69/#74: passphrase and biometric proofs both release the same
  // private-key PEM into this one function. Pair verification and the
  // unlocked-key lifecycle (lockKey here, timeout under #74) are identical
  // for both proofs, and neither proof bypasses this check.
  async function acceptUnlockedPrivateKey(unlocked: string, publicKeyPemOverride?: string, unlockPassphrase?: string, managerIdentityIdOverride?: string) {
    const publicKeyPem = publicKeyPemOverride ?? storedKey?.publicKeyPem;
    if (!publicKeyPem) return;
    await verifyAdminKeyPair(publicKeyPem, unlocked);
    unlockSession.unlock({ privateKeyPem: unlocked });
    setPrivateKeyPem(unlocked);
    setPassphrase('');
    setStatus('Admin key unlocked on this device.');
    const owner = isOwner || storedKey?.isOwner === true;
    if (owner) await loadSigningKey(unlocked, unlockPassphrase);
    // Issue #144 background work at unlock (never blocks or fails the
    // unlock): the owner resumes recovery rewraps for reset manager keys,
    // and every manager verifies their own pending staged wraps.
    const ownManagerIdentityId = managerIdentityIdOverride ?? storedKey?.managerIdentityId;
    void runUnlockBackgroundTasks(unlocked, ownManagerIdentityId, owner).catch(() => undefined);
  }

  function makeRewrapApi(): RewrapApi {
    return {
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        const response = await apiRequest(path, init);
        const result = await response.json() as { error?: string; operation?: unknown };
        if (!response.ok) throw new Error(result.error ?? 'Request failed.');
        // The readings router wraps operations as { operation }; the
        // rewrap client expects the bare summary.
        if (result.operation !== undefined && !(result as { state?: unknown }).state) return result.operation as T;
        return result as T;
      },
    };
  }

  async function runUnlockBackgroundTasks(privateKeyPemNow: string, ownManagerIdentityId: string | undefined, owner: boolean) {
    try {
      if (owner) await autoRecoveryRewrap(privateKeyPemNow);
      if (ownManagerIdentityId) await verifyPendingRewraps(privateKeyPemNow, ownManagerIdentityId);
      await noteKeyResetStatus();
    } catch { /* Best-effort: the unlock already succeeded; pending states resurface at the next unlock. */ }
  }

  // Issue #144: on owner unlock, rewrap every retained session that is
  // missing a wrap for a reset manager's new identity (including sessions
  // recorded during the gap, enumerated fresh here). Resumes the pending
  // operation when it already covers the missing set; otherwise prepares
  // a new 'reset-key' operation. The recovered manager's own verification
  // at their unlock is still required before commit.
  async function autoRecoveryRewrap(privateKeyPemNow: string) {
    const ownManagerIdentityId = storedKey?.managerIdentityId;
    if (!ownManagerIdentityId) return;
    const resetsResponse = await apiRequest('/api/readings/rewrap/reset-rewraps');
    if (!resetsResponse.ok) return;
    const { resets } = await resetsResponse.json() as {
      resets?: Array<{ firebaseUid: string; newManagerIdentityId: string | null }>;
    };
    const pending = (resets ?? []).filter(reset => reset.newManagerIdentityId !== null);
    if (!pending.length) return;
    const api = makeRewrapApi();
    const targetManagers = await fetchOfferableManagersWithKeys();
    const sessionsResponse = await apiRequest('/api/sessions');
    if (!sessionsResponse.ok) return;
    const { sessions } = await sessionsResponse.json() as {
      sessions?: Array<{ id: string; envelope: EncryptedSession }>;
    };
    const retained = sessions ?? [];
    for (const reset of pending) {
      const newManagerIdentityId = reset.newManagerIdentityId!;
      const missing = retained.filter(record => !envelopeHasWrapFor(record.envelope, newManagerIdentityId));
      const operationsResponse = await apiRequest(
        `/api/readings/rewrap/operations?managerIdentityId=${encodeURIComponent(newManagerIdentityId)}`,
      );
      const operations = operationsResponse.ok
        ? ((await operationsResponse.json()) as { operations?: RewrapOperationSummary[] }).operations ?? []
        : [];
      const pendingOp = operations.find(operation => operation.kind === 'reset-key' && operation.state !== 'committed');
      const resumeSessions = pendingOp
        ? retained.filter(record => pendingOp.sessionIds.includes(record.id))
        : [];
      const canResume = pendingOp !== undefined
        && resumeSessions.length === pendingOp.sessionIds.length
        && missing.every(record => pendingOp.sessionIds.includes(record.id));
      if (canResume && pendingOp) {
        const operation = await runRewrapOperation(api, {
          kind: 'reset-key',
          privateKeyPem: privateKeyPemNow,
          ownManagerIdentityId,
          targetManagers,
          sessions: resumeSessions,
          resumeOperationId: pendingOp.id,
        });
        if (operation.state !== 'committed') {
          setStatus(`Recovery rewrap for a reset manager key is ${operation.state}; ${operation.missingVerifications} verification(s) remain. Retained sessions stay accessible with their current wraps.`);
        }
      } else if (missing.length) {
        const operation = await runRewrapOperation(api, {
          kind: 'reset-key',
          privateKeyPem: privateKeyPemNow,
          ownManagerIdentityId,
          targetManagers,
          sessions: missing,
        });
        if (operation.state !== 'committed') {
          setStatus(`Recovery rewrap for a reset manager key is ${operation.state}; ${operation.missingVerifications} verification(s) remain. Retained sessions stay accessible with their current wraps.`);
        }
      }
    }
  }

  async function fetchOfferableManagersWithKeys(): Promise<Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>> {
    // Owner-only full set (#203): rewrap targets include managers whose
    // identities exist but are not admitted yet (e.g. a reset manager's
    // new identity), so this must not read the recorder-facing
    // admitted-only listing.
    const response = await apiRequest('/api/readings/public-key/all');
    if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? 'Could not load the manager keys.');
    return ((await response.json()) as {
      managers: Array<{ managerIdentityId: string; publicKeyPem: string; keyId?: string }>;
    }).managers;
  }

  // Issue #144: at the recovered manager's unlock, verify their own staged
  // wraps for every pending operation targeting their new identity. An
  // incomplete rewrap simply stays pending (never data loss); the owner
  // commits on a later unlock once verification is complete.
  async function verifyPendingRewraps(privateKeyPemNow: string, ownManagerIdentityId: string) {
    const response = await apiRequest(
      `/api/readings/rewrap/operations?managerIdentityId=${encodeURIComponent(ownManagerIdentityId)}`,
    );
    if (!response.ok) return;
    const { operations } = await response.json() as { operations?: RewrapOperationSummary[] };
    const api = makeRewrapApi();
    for (const operation of operations ?? []) {
      if (operation.state !== 'wraps-uploaded' && operation.state !== 'verified') continue;
      await verifyOwnRewrapWraps(api, {
        operationId: operation.id,
        privateKeyPem: privateKeyPemNow,
        ownManagerIdentityId,
        expectedKeyHashes: operation.sessionKeyHashes,
      });
      if (operation.kind === 'reset-key') {
        setStatus('Your pending recovery rewrap is verified for this key. Retained history appears here once the owner commits the rewrap on their next unlock; sessions not yet rewrapped remain stored.');
      }
    }
  }

  async function noteKeyResetStatus() {
    const response = await apiRequest('/api/readings/manager-identity/reset-status');
    if (!response.ok) return;
    const { reset } = await response.json() as { reset?: { status?: string } | null };
    if (reset?.status === 'awaiting-rewrap') {
      setStatus('This key was reset by the owner and is awaiting the recovery rewrap of retained history. Sessions you cannot decrypt yet remain stored and appear once the rewrap commits.');
    }
  }

  // Owner only (#138): the signing private key is wrapped with a secret
  // derived from the unlocked admin private key — no third password to
  // remember, and passphrase rotation (which leaves the admin key itself
  // unchanged) cannot orphan it. Keys created before this derivation
  // existed were wrapped with the admin passphrase directly; those still
  // unwrap via the passphrase fallback when unlocking by passphrase.
  async function loadSigningKey(unlockedAdminPrivateKeyPem: string, unlockPassphrase?: string) {
    try {
      const response = await apiRequest('/api/readings/owner-signing-key/own');
      if (!response.ok) { setSigningRecord(null); return; }
      const record = await response.json() as {
        publicKeyPem: string; keyId: string; encryptedPrivateKey: string; salt: string; iv: string; kdfIterations: number;
      };
      setSigningRecord({ publicKeyPem: record.publicKeyPem, keyId: record.keyId });
      try {
        const existing = await apiRequest('/api/readings/manager-directory');
        setDirectoryVersion(existing.ok ? ((await existing.json()) as { version: number }).version : null);
      } catch { /* directory state stays unknown */ }
      const derivedSecret = btoa(unlockedAdminPrivateKeyPem);
      let unwrapped = '';
      try {
        unwrapped = await unlockWithPassphrase(record, derivedSecret);
      } catch {
        if (unlockPassphrase) {
          try { unwrapped = await unlockWithPassphrase(record, unlockPassphrase); } catch { unwrapped = ''; }
        }
      }
      if (!unwrapped) {
        setSigningPrivateKeyPem('');
        setSigningStatus('Could not unwrap the owner signing key with this unlocked admin key. Unlock with your admin passphrase to enable publishing.');
        return;
      }
      setSigningPrivateKeyPem(unwrapped);
      setSigningStatus('');
      await maybePublishDirectory(unwrapped);
    } catch {
      setSigningRecord(null);
      setSigningPrivateKeyPem('');
    }
  }

  async function unlockKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!storedKey) return;
    const key = backoffKeyFor(storedKey);
    const remaining = backoffRemainingMs(readBackoffState(backoffStorage, key), Date.now());
    if (remaining > 0) {
      setNowMs(Date.now());
      setStatus(`Too many failed unlock attempts. Try again in ${Math.ceil(remaining / 1000)} seconds.`);
      return;
    }
    setBusy(true);
    setStatus('Unlocking admin key…');
    try {
      const unlocked = await unlockWithPassphrase(storedKey, passphrase);
      await acceptUnlockedPrivateKey(unlocked, undefined, passphrase, storedKey.managerIdentityId);
      resetUnlockBackoff(backoffStorage, key);
    } catch (error) {
      const state = recordFailedUnlock(backoffStorage, key, Date.now());
      setNowMs(Date.now());
      const waitSeconds = Math.ceil(backoffRemainingMs(state, Date.now()) / 1000);
      setStatus(error instanceof Error && error.message.includes('does not match')
        ? error.message
        : `Could not unlock the admin key. Check your passphrase and try again. Wait ${waitSeconds} seconds before retrying.`);
    } finally { setBusy(false); }
  }

  async function unlockWithBiometrics() {
    if (!storedKey) return;
    // Same exponential backoff as passphrase unlock (issue #74): biometric
    // is just another proof into the same unlock lifecycle, so repeated
    // failures must not be retryable without the growing wait either.
    const key = backoffKeyFor(storedKey);
    const remaining = backoffRemainingMs(readBackoffState(backoffStorage, key), Date.now());
    if (remaining > 0) {
      setNowMs(Date.now());
      setStatus(`Too many failed unlock attempts. Try again in ${Math.ceil(remaining / 1000)} seconds.`);
      return;
    }
    setBusy(true);
    setStatus('Waiting for Face ID or fingerprint…');
    try {
      const unlocked = await biometricUnlock.unlock();
      await acceptUnlockedPrivateKey(unlocked, undefined, undefined, storedKey.managerIdentityId);
      resetUnlockBackoff(backoffStorage, key);
    } catch (error) {
      // A user cancellation is not a failed guess; every other failure
      // (including a key-pair mismatch after release) backs off like a
      // wrong passphrase. The passphrase form stays available as fallback.
      const cancelled = error instanceof BiometricUnlockError && error.kind === 'cancelled';
      if (!cancelled) {
        recordFailedUnlock(backoffStorage, key, Date.now());
        setNowMs(Date.now());
      }
      setStatus(error instanceof Error && error.message.includes('does not match')
        ? error.message
        : error instanceof BiometricUnlockError
          ? error.message
          : 'Biometric unlock did not complete. You can unlock with your passphrase.');
    } finally { setBusy(false); }
  }

  async function enableBiometricUnlock() {
    if (!privateKeyPem) return;
    setBusy(true);
    setStatus('Waiting for Face ID or fingerprint to enable biometric unlock on this device…');
    try {
      // Enrollment uses the already-unlocked private key, so it can only be
      // enabled by someone who just proved the passphrase on this device.
      const publicKeyFingerprint = storedKey ? await getPublicKeyFingerprint(storedKey.publicKeyPem) : null;
      await biometricUnlock.enroll(privateKeyPem, { publicKeyFingerprint });
      setBiometricState(await biometricUnlock.getState());
      setStatus('Biometric unlock is on for this device. Your passphrase still works as a fallback.');
    } catch (error) {
      setStatus(error instanceof BiometricUnlockError
        ? error.message
        : 'Biometric unlock could not be enabled on this device. Your passphrase still works as a fallback.');
    } finally { setBusy(false); }
  }

  async function disableBiometricUnlock() {
    setBusy(true);
    setStatus('Turning off biometric unlock on this device…');
    try {
      await biometricUnlock.disableOnThisDevice();
      setBiometricState(await biometricUnlock.getState());
      setStatus('Biometric unlock is off on this device. Unlock with your passphrase.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Biometric unlock could not be turned off on this device.');

    } finally { setBusy(false); }
  }

  // Background out-of-range alerts (#33): enrollment copies the unlocked
  // key into device-local encrypted storage while unlocked (see
  // src/push/background-decryption.ts). Limits themselves are owned by
  // unit types (#29), so enrollment stores the device's current limits
  // (none configured yet means notices stay generic until limits exist).
  async function enableBackgroundChecks() {
    if (!privateKeyPem) return;
    setBusy(true);
    setStatus('Enrolling background out-of-range checks on this device…');
    try {
      const currentLimits = await backgroundDecryption.getLimits().catch(() => undefined);
      await backgroundDecryption.enroll(privateKeyPem, currentLimits ?? {});
      setBackgroundEnrolled(true);
      setStatus('Background decryption is enrolled on this device. Turn on background out-of-range alerts in the notifications section below for counts; without opt-in, notices only say a session arrived.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Background checks could not be enrolled on this device.');
    } finally { setBusy(false); }
  }

  async function disableBackgroundChecks() {
    setBusy(true);
    setStatus('Turning off background out-of-range checks on this device…');
    try {
      await backgroundDecryption.clear();
      setBackgroundEnrolled(false);
      setStatus('Background decryption is off on this device. New-upload notices will only say a session arrived.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Background checks could not be turned off on this device.');
    } finally { setBusy(false); }
  }

  async function recoverKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!storedKey?.recoveryEncryptedPrivateKey || !storedKey.recoverySalt ||
      !storedKey.recoveryIv || !storedKey.recoveryKdfIterations) {
      setStatus('A recovery key has not been configured for this admin key.');
      return;
    }
    if (newPassphrase.length < MIN_PASSPHRASE_LENGTH) { setStatus(`Use a new passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters.`); return; }
    if (newPassphrase !== newConfirmation) { setStatus('The new passphrases do not match.'); return; }
    const key = backoffKeyFor(storedKey);
    const remaining = backoffRemainingMs(readBackoffState(backoffStorage, key), Date.now());
    if (remaining > 0) {
      setNowMs(Date.now());
      setStatus(`Too many failed attempts. Try again in ${Math.ceil(remaining / 1000)} seconds.`);
      return;
    }
    setBusy(true);
    setStatus('Recovering and re-protecting the admin key…');
    try {
      const recoveryEnvelope: KeyEnvelope = {
        encryptedPrivateKey: storedKey.recoveryEncryptedPrivateKey,
        salt: storedKey.recoverySalt,
        iv: storedKey.recoveryIv,
        kdfIterations: storedKey.recoveryKdfIterations,
      };
      // Recovery restores the existing identity: the same private key is
      // re-protected under the new passphrase below (spec 7.1).
      const recoveredPrivateKey = await unlockWithRecoveryKey(recoveryEnvelope, recoveryInput.trim());
      await verifyAdminKeyPair(storedKey.publicKeyPem, recoveredPrivateKey);
      const passphraseEnvelope = await createPassphraseEnvelope(recoveredPrivateKey, newPassphrase);
      // Rotate the recovery key on use: issue a replacement for the same
      // private key so the just-used key is invalidated. Both envelopes are
      // installed in one server update, so there is no window where the old
      // recovery key remains valid alongside the new passphrase.
      const replacementRecoveryKey = generateRecoveryKey();
      const replacementRecoveryEnvelope = await createRecoveryEnvelope(recoveredPrivateKey, replacementRecoveryKey);
      const response = await apiRequest('/api/readings/manager-identity/recovery-rotation', jsonBody({
        passphraseEnvelope,
        recoveryEnvelope: replacementRecoveryEnvelope,
      }));
      await requireSuccess(response, 'Could not recover the admin key.');
      setStoredKey({
        ...storedKey,
        ...passphraseEnvelope,
        recoveryEncryptedPrivateKey: replacementRecoveryEnvelope.encryptedPrivateKey,
        recoverySalt: replacementRecoveryEnvelope.salt,
        recoveryIv: replacementRecoveryEnvelope.iv,
        recoveryKdfIterations: replacementRecoveryEnvelope.kdfIterations,
      });
      resetUnlockBackoff(backoffStorage, key);
      await acceptUnlockedPrivateKey(recoveredPrivateKey, undefined, undefined, storedKey.managerIdentityId);
      setRecoveryInput('');
      setNewPassphrase('');
      setNewConfirmation('');
      setShowRecovery(false);
      setRecoveryKeyToPrint(replacementRecoveryKey);
      setStatus('Admin key recovered. Your previous recovery key was invalidated; store the replacement recovery key now.');
    } catch (error) {
      const state = recordFailedUnlock(backoffStorage, key, Date.now());
      setNowMs(Date.now());
      const waitSeconds = Math.ceil(backoffRemainingMs(state, Date.now()) / 1000);
      setStatus(error instanceof Error && error.message.includes('does not match')
        ? error.message
        : `Recovery failed. Check the printed recovery key and try again. Wait ${waitSeconds} seconds before retrying.`);
    } finally { setBusy(false); }
  }

  // First-owner bootstrap handoff (issue #123): while the operator is
  // present, the owner enters the offline master recovery key held by the
  // operator. It exists only in this transient field: it is never sent to
  // the server, stored, or bundled. The browser derives the ciphertext
  // master-recovery envelope from the unlocked private key and downloads it
  // as a file for the operator `attach-master` step; the raw key returns to
  // offline operator custody.
  async function createSigningKey() {
    if (!privateKeyPem) return;
    setBusy(true);
    setSigningStatus('');
    try {
      const pair = await generateSigningKeyPair();
      // Wrapped with a secret derived from the unlocked admin private
      // key: no extra passphrase to remember, and admin passphrase
      // rotation (same admin key) cannot orphan the signing key.
      const envelope = await createPassphraseEnvelope(pair.privateKeyPem, btoa(privateKeyPem));
      const response = await apiRequest(
        '/api/readings/owner-signing-key',
        jsonBody({ publicKeyPem: pair.publicKeyPem, keyId: pair.keyId, ...envelope }),
      );
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? 'Could not create the owner signing key.');
      setSigningRecord({ publicKeyPem: pair.publicKeyPem, keyId: pair.keyId });
      setSigningPrivateKeyPem(pair.privateKeyPem);
      setSigningStatus('Owner signing key created. Give each recorder its fingerprint below (or the QR code) once, out-of-band.');
      await maybePublishDirectory(pair.privateKeyPem);
    } catch (error) {
      setSigningStatus(error instanceof Error ? error.message : 'Could not create the owner signing key.');
    } finally {
      setBusy(false);
    }
  }

  async function fetchOfferableManagers(): Promise<Array<{ managerIdentityId: string; keyId: string; isOwner?: boolean; admitted?: boolean }>> {
    // Owner-only full set (#203): the signed directory is built from every
    // current identity of an active manager, admitted or not — publishing
    // it is the admission decision. The recorder-facing /public-key
    // listing (admitted only) would never let a new manager in.
    const keysResponse = await apiRequest('/api/readings/public-key/all');
    if (!keysResponse.ok) throw new Error(((await keysResponse.json()) as { error?: string }).error ?? 'Could not load the manager keys.');
    return ((await keysResponse.json()) as {
      managers: Array<{ managerIdentityId: string; keyId: string; isOwner?: boolean; admitted?: boolean }>;
    }).managers.map(manager => ({
      managerIdentityId: manager.managerIdentityId,
      keyId: manager.keyId,
      isOwner: manager.isOwner,
      admitted: manager.admitted,
    }));
  }

  async function publishDirectoryVersion(
    signingPem: string,
    version: number,
    managers: Array<{ managerIdentityId: string; keyId: string }>,
  ): Promise<void> {
    const directory = canonicalManagerDirectory(version, managers);
    const signature = await signManagerDirectory(signingPem, directory);
    const response = await apiRequest('/api/readings/manager-directory', jsonBody({ version, directory, signature }));
    if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? 'Could not publish the manager directory.');
    setDirectoryVersion(version);
  }

  // Automatic publish (#138, admission #203): the directory content is a
  // deterministic function of the owner full set and the server re-verifies
  // signature + per-entry identity/key + monotonic version, so publishing
  // on unlock when the set changed adds no trust risk — and because the
  // offered set only flips at publish, recorders keep recording between a
  // joiner creating their identity and this publish admitting them.
  // Manual publish below remains as a force/repair path.
  async function maybePublishDirectory(signingPem: string) {
    try {
      const fullSet = await fetchOfferableManagers();
      const existing = await apiRequest('/api/readings/manager-directory');
      let latest: { version: number; directory: string } | null = null;
      if (existing.ok) latest = await existing.json() as { version: number; directory: string };
      setDirectoryVersion(latest?.version ?? null);
      // Genesis (#203): the first published directory is exactly {owner};
      // the owner's identity is admitted from creation, so /public-key
      // serves {owner} even before this v1 exists. Later managers are
      // admitted by subsequent publishes listing them.
      const managers = latest ? fullSet : fullSet.filter(manager => manager.isOwner);
      if (latest && canonicalManagerDirectory(latest.version, managers) === latest.directory) return;
      const nextVersion = (latest?.version ?? 0) + 1;
      await publishDirectoryVersion(signingPem, nextVersion, managers);
      setSigningStatus(`Signed manager directory v${nextVersion} published automatically for ${managers.length} manager(s).`);
    } catch { /* best-effort: manual publish button remains */ }
  }

  async function publishManagerDirectory() {
    if (!signingPrivateKeyPem) return;
    setBusy(true);
    setSigningStatus('');
    try {
      const managers = await fetchOfferableManagers();
      let version = 1;
      const existing = await apiRequest('/api/readings/manager-directory');
      if (existing.ok) version = ((await existing.json()) as { version: number }).version + 1;
      await publishDirectoryVersion(signingPrivateKeyPem, version, managers);
      setSigningStatus(`Signed manager directory v${version} published for ${managers.length} manager(s). Recorders verify it against your signing fingerprint automatically.`);
    } catch (error) {
      setSigningStatus(error instanceof Error ? error.message : 'Could not publish the manager directory.');
    } finally { setBusy(false); }
  }

  // Issue #144: immediately republish the signed directory after an owner
  // Reset key or manager delete from the accounts table, so recorders stop
  // being offered the displaced/retired key without waiting for the next
  // owner unlock (which auto-publishes anyway via maybePublishDirectory).
  async function republishManagerDirectory() {
    if (!signingPrivateKeyPem) return;
    try {
      const managers = await fetchOfferableManagers();
      const existing = await apiRequest('/api/readings/manager-directory');
      const nextVersion = (existing.ok
        ? ((await existing.json()) as { version: number }).version
        : 0) + 1;
      await publishDirectoryVersion(signingPrivateKeyPem, nextVersion, managers);
      setSigningStatus(`Signed manager directory v${nextVersion} published for ${managers.length} manager(s).`);
    } catch { /* Best-effort: the next owner unlock republishes automatically. */ }
  }

  async function createMasterEnvelopeFile() {
    if (!privateKeyPem || !masterKeyInput.trim()) return;
    setBusy(true);
    setStatus('Creating the master recovery envelope…');
    try {
      const masterEnvelope = await createMasterEnvelopeFromPrivateKey(privateKeyPem, masterKeyInput.trim());
      setMasterKeyInput('');
      const payload = JSON.stringify({
        managerIdentityId: storedKey?.managerIdentityId ?? null,
        keyId: storedKey?.keyId ?? null,
        masterEnvelope,
      }, null, 2);
      const url = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'master-recovery-envelope.json';
      anchor.click();
      URL.revokeObjectURL(url);
      setStatus('Master recovery envelope file created. Give the file (never the master key) to the platform operator for the attach step. The master key was not sent anywhere; keep it in offline operator custody.');
    } catch (error) {
      setMasterKeyInput('');
      setStatus(error instanceof Error ? error.message : 'Could not create the master recovery envelope.');
    } finally { setBusy(false); }
  }

  async function createOrReplaceRecoveryKey() {
    if (!privateKeyPem) return;
    setBusy(true);
    setStatus('Creating a new printed recovery key…');
    try {
      const recoveryKey = generateRecoveryKey();
      const envelope = await createRecoveryEnvelope(privateKeyPem, recoveryKey);
      const response = await apiRequest('/api/readings/manager-identity/recovery', jsonBody(envelope));
      await requireSuccess(response, 'Could not save the recovery key.');
      setStoredKey(storedKey ? {
        ...storedKey,
        recoveryEncryptedPrivateKey: envelope.encryptedPrivateKey,
        recoverySalt: envelope.salt,
        recoveryIv: envelope.iv,
        recoveryKdfIterations: envelope.kdfIterations,
      } : storedKey);
      setRecoveryKeyToPrint(recoveryKey);
      setStatus('A new recovery key is ready to print.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not create the recovery key.');
    } finally { setBusy(false); }
  }

  function lockKey() {
    // Clears key material in the unlock session; onLock clears React state,
    // which unmounts the dashboard and its decrypted readings. The account
    // session stays signed in.
    unlockSession.lock('manual');
  }

  if (checkingKey || keyLoadFailed) {
    return (
      <section className="admin-key" aria-label="Admin key vault">
        <h2>Admin encryption key</h2>
        <p role="status">{status}</p>
        {keyLoadFailed && (
          <button type="button" onClick={() => window.location.reload()}>Retry loading admin key</button>
        )}
      </section>
    );
  }

  if (recoveryKeyToPrint) {
    return (
      <section className="admin-key recovery-print" aria-labelledby="recovery-key-title">
        <p role="status">{status}</p>
        <h2 id="recovery-key-title">Your printed recovery key</h2>
        <p><strong>Print this now and store it somewhere physically secure.</strong> It is the only way to recover the admin private key if this device and its passphrase are lost.</p>
        <code className="recovery-key-value" aria-label="Recovery key">{recoveryKeyToPrint}</code>
        <p>This key can restore access on a fresh device and remains valid until you generate a replacement. It is shown only once and is never sent to the server.</p>
        {storedKey && <AdminPublicKeyFingerprint publicKeyPem={storedKey.publicKeyPem} />}
        <button type="button" onClick={() => window.print()}>Print recovery key</button>
        <button type="button" onClick={() => setRecoveryKeyToPrint(null)}>I've stored my recovery key</button>
      </section>
    );
  }

  if (privateKeyPem) {
    const keyPage = (
      <>
        <p role="status">{status}</p>
        {storedKey && <AdminPublicKeyFingerprint publicKeyPem={storedKey.publicKeyPem} />}
        <p>For safety this unlock locks automatically after 15 minutes without activity, or 8 hours after unlocking, whichever comes first. Switching tabs does not lock it. Locking does not sign you out. Use &ldquo;Lock admin key&rdquo; in the manager navigation to lock it now on any page.</p>
        <p>{storedKey?.recoveryEncryptedPrivateKey
          ? 'A printed recovery key is configured. You can replace it if you need a fresh copy.'
          : 'No printed recovery key is configured yet. Create one before relying on this device as your only way to access historical readings.'}</p>
        <button type="button" disabled={busy} onClick={() => void createOrReplaceRecoveryKey()}>
          {storedKey?.recoveryEncryptedPrivateKey ? 'Generate replacement recovery key' : 'Generate printed recovery key'}
        </button>
        {(isOwner || storedKey?.isOwner === true) && (
          <div className="owner-bootstrap">
            <h3>Company owner setup</h3>
            <p>{MASTER_RECOVERY_AGREEMENT_TEXT}</p>
            <p>During one-time provisioning, with the platform operator present, enter the offline master recovery key the operator holds. This page uses it only in this browser to create the encrypted envelope file below; the key itself is never sent to or stored on the server. Give the envelope file to the operator, who attaches it and verifies that owner setup is complete. The master key is only for exceptional recovery if you lose both this passphrase and your printed recovery key.</p>
            <label htmlFor="admin-master-recovery-key">Offline master recovery key (operator present)</label>
            <input id="admin-master-recovery-key" type="password" autoComplete="off"
              value={masterKeyInput} onChange={(event) => setMasterKeyInput(event.target.value)} />
            <button type="button" disabled={busy || !masterKeyInput.trim()} onClick={() => void createMasterEnvelopeFile()}>
              Create master recovery envelope file
            </button>
            <h4>Owner signing key &amp; manager directory</h4>
            {signingRecord ? (
              <>
                <p>Share this signing fingerprint with each recorder once, out-of-band (in person, printed sheet, or the QR code). Recorders pin it and then verify every manager change against your signed directory automatically &mdash; no more gathering every manager&rsquo;s fingerprint.</p>
                <AdminPublicKeyFingerprint publicKeyPem={signingRecord.publicKeyPem} showQr />
                <p>{directoryVersion === null
                  ? 'Manager directory: not published yet — it publishes automatically on unlock when managers change.'
                  : `Manager directory: v${directoryVersion} published.`}</p>
                <button type="button" disabled={busy || !signingPrivateKeyPem} onClick={() => void publishManagerDirectory()}>
                  Publish signed manager directory
                </button>
                {!signingPrivateKeyPem && <p>Unlock with your admin passphrase to enable publishing.</p>}
              </>
            ) : (
              <>
                <p>No owner signing key yet. Create one &mdash; it is protected by your unlocked admin key, so there is no extra passphrase to remember &mdash; give recorders its fingerprint once out-of-band, then publish the signed directory.</p>
                <button type="button" disabled={busy} onClick={() => void createSigningKey()}>
                  Create owner signing key
                </button>
              </>
            )}
            {signingStatus && <p role="status">{signingStatus}</p>}
          </div>
        )}
        <div className="biometric-unlock">
          {biometricState?.kind === 'enrolled' ? (
            <>
              <p>Face ID or fingerprint unlock is on for this device. Your passphrase still works as a fallback.</p>
              <button type="button" disabled={busy} onClick={() => void disableBiometricUnlock()}>
                Turn off biometric unlock on this device
              </button>
            </>
          ) : biometricState?.kind === 'supported-not-enrolled' ? (
            <>
              <p>Optionally unlock with Face ID or fingerprint on this device next time. Your passphrase remains the fallback.</p>
              <button type="button" disabled={busy} onClick={() => void enableBiometricUnlock()}>
                Enable Face ID or fingerprint unlock on this device
              </button>
            </>
          ) : biometricState?.kind === 'unsupported' ? (
            <p>Face ID or fingerprint unlock is not available on this device or browser. You can keep unlocking with your passphrase.</p>
          ) : (
            <p>Checking biometric unlock support on this device…</p>
          )}
        </div>
        <div className="background-checks">
          {backgroundEnrolled ? (
            <>
              <p>Background decryption is enrolled on this device. With background out-of-range alerts also turned on below, new-upload notices can report the out-of-range count while the app is closed.</p>
              <button type="button" disabled={busy} onClick={() => void disableBackgroundChecks()}>
                Turn off background decryption on this device
              </button>
            </>
          ) : backgroundEnrolled === false ? (
            <>
              <p>Optionally let this trusted device decrypt new sessions in the background and report out-of-range counts in the new-upload notice. The unlocked admin key is copied into device-local encrypted storage; turning this off wipes it.</p>
              <button type="button" disabled={busy} onClick={() => void enableBackgroundChecks()}>
                Enable background decryption on this device
              </button>
            </>
          ) : (
            <p>Checking background decryption on this device…</p>
          )}
        </div>
      </>
    );
    const managerContext: AdminKeyContext = {
      privateKeyPem,
      managerIdentityId: storedKey?.managerIdentityId,
      isOwner: isOwner || storedKey?.isOwner === true,
      onLock: lockKey,
      keyPage,
      onManagerDirectoryChanged: republishManagerDirectory,
    };
    return children ? (
      <>{children(managerContext)}</>
    ) : (
      <section className="admin-key" aria-label="Admin key vault">{keyPage}</section>
    );
  }

  return (
    <section className="admin-key" aria-labelledby="admin-key-title">
      <h2 id="admin-key-title">Admin encryption key</h2>
      <p>The private key is encrypted in your browser with a separate passphrase. Only encrypted key envelopes and the public key are stored on the server. Your login password does not protect or change this key.</p>
      {storedKey ? (
        <>
          {!showRecovery ? (
            <>
              <form onSubmit={(event) => void unlockKey(event)}>
                <label htmlFor="admin-key-passphrase">Admin key passphrase</label>
                <input id="admin-key-passphrase" type="password" autoComplete="current-password"
                  value={passphrase} onChange={(event) => setPassphrase(event.target.value)} required />
                {backoffRemaining > 0 && (
                  <p>Too many failed attempts. Try again in {Math.ceil(backoffRemaining / 1000)} seconds.</p>
                )}
                <button type="submit" disabled={busy || backoffRemaining > 0}>{busy ? 'Unlocking…' : 'Unlock admin key'}</button>
              </form>
              {biometricState?.kind === 'enrolled' && (
                <button type="button" disabled={busy || backoffRemaining > 0} onClick={() => void unlockWithBiometrics()}>
                  Unlock with Face ID or fingerprint
                </button>
              )}
              {biometricState?.kind === 'unsupported' && (
                <p>Face ID or fingerprint unlock is not available on this device or browser. You can keep unlocking with your passphrase.</p>
              )}
              {storedKey.recoveryEncryptedPrivateKey && (
                <button type="button" disabled={busy} onClick={() => { setShowRecovery(true); setStatus('Enter your printed recovery key and choose a new passphrase.'); }}>
                  Recover on this device
                </button>
              )}
            </>
          ) : (
            <form onSubmit={(event) => void recoverKey(event)}>
              <label htmlFor="admin-recovery-key">Printed recovery key</label>
              <input id="admin-recovery-key" type="text" autoComplete="off" spellCheck={false}
                value={recoveryInput} onChange={(event) => setRecoveryInput(event.target.value)} required />
              <p>Successful recovery invalidates the recovery key you just used and issues a replacement to print. The same private key is re-protected under your new passphrase.</p>
              <label htmlFor="admin-recovery-new-passphrase">Create a new admin key passphrase</label>
              <input id="admin-recovery-new-passphrase" type="password" autoComplete="new-password"
                minLength={MIN_PASSPHRASE_LENGTH} value={newPassphrase} onChange={(event) => setNewPassphrase(event.target.value)} required />
              <p>At least {MIN_PASSPHRASE_LENGTH} characters. {assessPassphrase(newPassphrase).suggestions.join(' ')}</p>
              <label htmlFor="admin-recovery-confirm-passphrase">Confirm new passphrase</label>
              <input id="admin-recovery-confirm-passphrase" type="password" autoComplete="new-password"
                minLength={MIN_PASSPHRASE_LENGTH} value={newConfirmation} onChange={(event) => setNewConfirmation(event.target.value)} required />
              {backoffRemaining > 0 && (
                <p>Too many failed attempts. Try again in {Math.ceil(backoffRemaining / 1000)} seconds.</p>
              )}
              <button type="submit" disabled={busy || backoffRemaining > 0}>{busy ? 'Recovering…' : 'Recover admin key'}</button>
              <button type="button" disabled={busy} onClick={() => { setShowRecovery(false); setRecoveryInput(''); setNewPassphrase(''); setNewConfirmation(''); }}>
                Cancel recovery
              </button>
            </form>
          )}
        </>
      ) : (
        <form onSubmit={(event) => void setupKey(event)}>
          {isOwner && (
            <div className="owner-bootstrap">
              <p><strong>Company owner setup.</strong> {MASTER_RECOVERY_AGREEMENT_TEXT} The platform operator records this versioned agreement during provisioning. After creating your key and printing your personal recovery key, complete the operator-present master recovery envelope step on the key page.</p>
            </div>
          )}
          <label htmlFor="admin-key-new-passphrase">Create a separate admin key passphrase</label>
          <input id="admin-key-new-passphrase" type="password" autoComplete="new-password"
            value={passphrase} onChange={(event) => setPassphrase(event.target.value)} minLength={MIN_PASSPHRASE_LENGTH} required />
          <p>At least {MIN_PASSPHRASE_LENGTH} characters. {assessPassphrase(passphrase).suggestions.join(' ')}</p>
          <label htmlFor="admin-key-confirm-passphrase">Confirm passphrase</label>
          <input id="admin-key-confirm-passphrase" type="password" autoComplete="new-password"
            value={confirmation} onChange={(event) => setConfirmation(event.target.value)} minLength={MIN_PASSPHRASE_LENGTH} required />
          <button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create admin key'}</button>
        </form>
      )}
      <p role="status">{status}</p>
    </section>
  );
}
