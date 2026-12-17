import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY,
  extractFingerprints,
  getPublicKeyFingerprint,
  normalizeFingerprint,
  serializePinnedManagerKeys,
  type PinnedManagerKey,
} from './admin-key-crypto';
import { parseManagerDirectory, verifyManagerDirectory } from './owner-directory';
import { getManagerKeyId, type SessionKeyRecipient } from './session-crypto';
import {
  DIRECTORY_INVALID_MESSAGE,
  ROOT_FINGERPRINT_MISMATCH_MESSAGE,
  ROOT_SAVE_FAILED_MESSAGE,
  WAITING_FOR_SIGN_IN_MESSAGE,
  directoryManagersMatchDownloaded,
  enteredRootMatches,
  evaluateFingerprintVerification,
  fingerprintVerificationOutcome,
  planManagerKeyLoad,
  trustStateForDownloadedKeys,
  type KeyTrustStatus,
  type TrustEntryMode,
} from './key-trust-state';

/**
 * Manager public-key trust for the recorder form (issue #68 extraction,
 * updated for multi-manager envelope v2 in #69). Owns the full-set
 * fingerprint verification flow and the upload-recipients lookup that
 * session encryption depends on; the session hook only calls
 * `getUploadRecipients(token)`. When verification is not required, the
 * downloaded manager list is cached for the app session.
 *
 * Issue #121: after SMS MFA the API token can lag the mounted form, so
 * a missing token is a recoverable `loading` wait that re-probes until
 * sign-in is ready (never the old dead-end error with no entry field).
 * Pure trust decisions live in key-trust-state.ts.
 */

export type { KeyTrustStatus, TrustEntryMode } from './key-trust-state';

export type DownloadedManagerKey = { managerIdentityId: string; publicKeyPem: string; keyId: string };

let cachedManagers: SessionKeyRecipient[] | undefined;

/** How often the token-waiting loop re-probes getApiToken() after SMS MFA. */
const TOKEN_WAIT_INTERVAL_MS = 1000;

/** Owner-signed directory pins (#138): root fingerprint + last seen version. */
const OWNER_SIGNING_FINGERPRINT_STORAGE_KEY = 'templog.owner-signing-fingerprint.v1';
const OWNER_DIRECTORY_VERSION_STORAGE_KEY = 'templog.owner-directory-version.v1';

type FetchedDirectory = {
  version: number;
  directory: string;
  signature: string;
  signingPublicKeyPem: string;
  signingKeyId: string;
};

function waitForTokenRetry(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, TOKEN_WAIT_INTERVAL_MS); });
}

export function useAdminKeyTrust(requireKeyVerification: boolean) {
  const [managers, setManagers] = useState<DownloadedManagerKey[]>([]);
  const [fingerprintEntry, setFingerprintEntry] = useState('');
  const [keyTrustStatus, setKeyTrustStatus] = useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [entryMode, setEntryMode] = useState<TrustEntryMode>('full-set');
  const directoryRef = useRef<FetchedDirectory | null>(null);

  // Latest trust state for the stable getUploadRecipients callback below.
  const managersRef = useRef(managers);
  managersRef.current = managers;
  const keyTrustStatusRef = useRef(keyTrustStatus);
  keyTrustStatusRef.current = keyTrustStatus;

  useEffect(() => {
    if (!requireKeyVerification) return;
    let active = true;
    void (async () => {
      try {
        // Delayed token after SMS MFA: stay in `loading` and keep
        // re-probing while mounted instead of failing dead-end. The
        // form only mounts for a signed-in recorder, so waiting here
        // ends as soon as Firebase/local auth publishes the token.
        let token = await getApiToken();
        while (active && planManagerKeyLoad(token).action === 'wait-for-token') {
          setKeyTrustStatus('loading');
          setKeyTrustMessage(WAITING_FOR_SIGN_IN_MESSAGE);
          await waitForTokenRetry();
          if (!active) return;
          token = await getApiToken();
        }
        if (!active || !token) return;
        const response = await fetch('/api/readings/public-key', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const result = await response.json() as {
          managers?: Array<{ managerIdentityId?: unknown; publicKeyPem?: unknown; keyId?: unknown }>;
          error?: string;
        };
        if (!response.ok || !Array.isArray(result.managers) || !result.managers.length) {
          throw new Error(result.error ?? 'The manager encryption keys are not available.');
        }
        const downloaded: DownloadedManagerKey[] = [];
        for (const manager of result.managers) {
          if (typeof manager.managerIdentityId !== 'string' || typeof manager.publicKeyPem !== 'string') {
            throw new Error('The downloaded manager key list is invalid.');
          }
          const keyId = await getManagerKeyId(manager.publicKeyPem);
          if (typeof manager.keyId === 'string' && normalizeFingerprint(manager.keyId) !== keyId) {
            throw new Error('A downloaded manager key does not match its stated fingerprint. Stop and confirm the fingerprints with the managers before continuing.');
          }
          downloaded.push({ managerIdentityId: manager.managerIdentityId, publicKeyPem: manager.publicKeyPem, keyId });
        }
        if (!downloaded.length) throw new Error('The downloaded manager key list is empty.');
        if (!active) return;
        setManagers(downloaded);
        cachedManagers = downloaded.map(manager => ({
          managerIdentityId: manager.managerIdentityId, publicKeyPem: manager.publicKeyPem, keyId: manager.keyId,
        }));
        // Signed-directory mode (#138): when the owner has published a
        // directory, trust anchors on the pinned owner signing root
        // instead of the legacy full-set pin. Absent/failing directory
        // fetch keeps the legacy flow below unchanged.
        let fetchedDirectory: FetchedDirectory | null = null;
        try {
          const directoryResponse = await fetch('/api/readings/manager-directory', {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
          });
          if (directoryResponse.ok) {
            const directory = await directoryResponse.json() as {
              version?: unknown; directory?: unknown; signature?: unknown; signingPublicKeyPem?: unknown;
            };
            if (typeof directory.directory === 'string' && typeof directory.signature === 'string'
              && typeof directory.signingPublicKeyPem === 'string' && typeof directory.version === 'number') {
              fetchedDirectory = {
                version: directory.version,
                directory: directory.directory,
                signature: directory.signature,
                signingPublicKeyPem: directory.signingPublicKeyPem,
                signingKeyId: normalizeFingerprint(await getPublicKeyFingerprint(directory.signingPublicKeyPem)),
              };
            }
          }
        } catch { fetchedDirectory = null; }
        if (!active) return;
        directoryRef.current = fetchedDirectory;
        if (fetchedDirectory) {
          setEntryMode('owner-root');
          const parsed = parseManagerDirectory(fetchedDirectory.directory);
          const pinnedRoot = localStorage.getItem(OWNER_SIGNING_FINGERPRINT_STORAGE_KEY);
          const pinnedVersion = Number(localStorage.getItem(OWNER_DIRECTORY_VERSION_STORAGE_KEY) ?? 0) || 0;
          const managersMatch = parsed !== null && directoryManagersMatchDownloaded(parsed.managers, downloaded);
          if (pinnedRoot === fetchedDirectory.signingKeyId && parsed && parsed.version >= pinnedVersion && managersMatch) {
            const signatureOk = await verifyManagerDirectory(
              fetchedDirectory.signingPublicKeyPem, fetchedDirectory.directory, fetchedDirectory.signature,
            );
            if (!active) return;
            if (!signatureOk) {
              setKeyTrustStatus('changed');
              setKeyTrustMessage(DIRECTORY_INVALID_MESSAGE);
              return;
            }
            try { localStorage.setItem(OWNER_DIRECTORY_VERSION_STORAGE_KEY, String(parsed.version)); } catch { /* version pin is best-effort */ }
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device verified the owner-signed manager directory.');
            return;
          }
          if (pinnedRoot && pinnedRoot !== fetchedDirectory.signingKeyId) {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The owner signing key offered by the server has changed since this device pinned it. Get the new owner signing fingerprint from the owner through a separate trusted channel (their dashboard or its QR code), then enter it below. If nobody told you about a change, stop and contact your manager before continuing.');
            return;
          }
          if (pinnedRoot) {
            setKeyTrustStatus('changed');
            setKeyTrustMessage(DIRECTORY_INVALID_MESSAGE);
            return;
          }
          setKeyTrustStatus('unverified');
          setKeyTrustMessage('This device has not verified the owner signing fingerprint yet. Get it from the owner through a separate trusted channel (the fingerprint or QR code on their dashboard), then enter that one fingerprint below.');
          return;
        }
        setEntryMode('full-set');
        const trust = trustStateForDownloadedKeys(
          downloaded,
          localStorage.getItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY),
          localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY),
        );
        setKeyTrustStatus(trust.status);
        setKeyTrustMessage(trust.message);
      } catch (error) {
        if (!active) return;
        // #135: a failed reload must not clobber an already-trusted device.
        // If the cached set still matches the pin, stay trusted; the next
        // successful load revalidates against the server list. Directory
        // mode never falls back to the legacy pin.
        if (!directoryRef.current && cachedManagers?.length) {
          const cachedTrust = trustStateForDownloadedKeys(
            cachedManagers.map(manager => ({ managerIdentityId: manager.managerIdentityId, keyId: manager.keyId ?? '' })),
            localStorage.getItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY),
            localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY),
          );
          if (cachedTrust.status === 'trusted') {
            setManagers(cachedManagers.map(manager => ({
              managerIdentityId: manager.managerIdentityId,
              publicKeyPem: manager.publicKeyPem,
              keyId: manager.keyId ?? '',
            })));
            setKeyTrustStatus('trusted');
            setKeyTrustMessage(cachedTrust.message);
            return;
          }
        }
        setKeyTrustStatus('error');
        setKeyTrustMessage(error instanceof Error ? error.message : 'Could not verify the manager public key.');
      }
    })();
    return () => { active = false; };
  }, [requireKeyVerification, loadAttempt]);

  /** Re-run the public-key load (panel Retry in the error state); never pins or trusts by itself. */
  const retryManagerKeyLoad = useCallback(() => {
    setKeyTrustStatus('loading');
    setKeyTrustMessage('');
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  async function verifyAdminPublicKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = extractFingerprints(fingerprintEntry);
    // Owner-root mode (#138): the entered fingerprint must be the owner
    // signing root; the directory signature + set equality do the rest.
    const directoryInfo = directoryRef.current;
    if (entryMode === 'owner-root' && directoryInfo) {
      if (!enteredRootMatches(entered, directoryInfo.signingKeyId)) {
        setKeyTrustMessage(ROOT_FINGERPRINT_MISMATCH_MESSAGE);
        return;
      }
      const source = managers.length ? managers : (cachedManagers ?? []);
      const downloaded: PinnedManagerKey[] = source.map(manager => ({
        managerIdentityId: manager.managerIdentityId, keyId: manager.keyId ?? '',
      }));
      const parsed = parseManagerDirectory(directoryInfo.directory);
      const signatureOk = parsed !== null && await verifyManagerDirectory(
        directoryInfo.signingPublicKeyPem, directoryInfo.directory, directoryInfo.signature,
      );
      if (!parsed || !signatureOk || !directoryManagersMatchDownloaded(parsed.managers, downloaded)) {
        setKeyTrustMessage(DIRECTORY_INVALID_MESSAGE);
        return;
      }
      let persisted = false;
      try {
        localStorage.setItem(OWNER_SIGNING_FINGERPRINT_STORAGE_KEY, directoryInfo.signingKeyId);
        localStorage.setItem(OWNER_DIRECTORY_VERSION_STORAGE_KEY, String(parsed.version));
        localStorage.removeItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY);
        localStorage.removeItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        persisted = localStorage.getItem(OWNER_SIGNING_FINGERPRINT_STORAGE_KEY) === directoryInfo.signingKeyId;
      } catch {
        persisted = false;
      }
      if (!persisted) {
        setKeyTrustMessage(ROOT_SAVE_FAILED_MESSAGE);
        return;
      }
      if (!managers.length && source.length) {
        setManagers(source.map(manager => ({
          managerIdentityId: manager.managerIdentityId,
          publicKeyPem: manager.publicKeyPem,
          keyId: manager.keyId ?? '',
        })));
      }
      setFingerprintEntry('');
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('Owner signing fingerprint verified and saved on this device. Future manager changes are verified against the owner-signed directory automatically.');
      return;
    }
    // #135: fall back to the cached downloaded set when component state was
    // lost (reload/remount race) but a verified list is already in memory,
    // so entry is never evaluated against an empty current set.
    const source = managers.length ? managers : (cachedManagers ?? []);
    const current: PinnedManagerKey[] = source.map(manager => ({
      managerIdentityId: manager.managerIdentityId, keyId: manager.keyId ?? '',
    }));
    const evaluated = evaluateFingerprintVerification(entered, current.map(manager => manager.keyId));
    if (!evaluated.accepted) {
      setKeyTrustMessage(evaluated.message);
      return;
    }
    // Persist first, read back to confirm, and only then transition to
    // trusted (#135): a saved pin must always come with the trusted state,
    // and a failed save stays in the entry state with an actionable message.
    let persisted = false;
    try {
      const serialized = serializePinnedManagerKeys(current);
      localStorage.setItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY, serialized);
      localStorage.removeItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
      persisted = localStorage.getItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY) === serialized;
    } catch {
      persisted = false;
    }
    const outcome = fingerprintVerificationOutcome(entered, current.map(manager => manager.keyId), persisted);
    if (outcome.status === 'trusted') {
      if (!managers.length) {
        setManagers(source.map(manager => ({
          managerIdentityId: manager.managerIdentityId,
          publicKeyPem: manager.publicKeyPem,
          keyId: manager.keyId ?? '',
        })));
      }
      setFingerprintEntry('');
    }
    setKeyTrustStatus(outcome.status);
    setKeyTrustMessage(outcome.message);
  }

  const getUploadRecipients = useCallback(async (token: string): Promise<SessionKeyRecipient[]> => {
    if (requireKeyVerification) {
      if (keyTrustStatusRef.current !== 'trusted' || !managersRef.current.length) {
        throw new Error('Verify the full manager fingerprint set before recording.');
      }
      return managersRef.current.map(manager => ({
        managerIdentityId: manager.managerIdentityId, publicKeyPem: manager.publicKeyPem, keyId: manager.keyId,
      }));
    }
    if (cachedManagers) return cachedManagers;
    const response = await fetch('/api/readings/public-key', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    const result = await response.json() as {
      managers?: Array<{ managerIdentityId?: unknown; publicKeyPem?: unknown; keyId?: unknown }>;
      error?: string;
    };
    if (!response.ok || !Array.isArray(result.managers) || !result.managers.length) {
      throw new Error(result.error ?? 'The manager encryption keys are not available.');
    }
    cachedManagers = result.managers.flatMap(manager =>
      typeof manager.managerIdentityId === 'string' && typeof manager.publicKeyPem === 'string'
        ? [{
            managerIdentityId: manager.managerIdentityId,
            publicKeyPem: manager.publicKeyPem,
            keyId: typeof manager.keyId === 'string' ? manager.keyId : undefined,
          }]
        : []);
    if (!cachedManagers.length) throw new Error('The downloaded manager key list is invalid.');
    return cachedManagers;
  }, [requireKeyVerification]);

  return {
    managers,
    fingerprintEntry,
    setFingerprintEntry,
    keyTrustStatus,
    keyTrustMessage,
    entryMode,
    verifyAdminPublicKey,
    retryManagerKeyLoad,
    getUploadRecipients,
  };
}
