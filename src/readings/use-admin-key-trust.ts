import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY,
  extractFingerprints,
  normalizeFingerprint,
  serializePinnedManagerKeys,
  type PinnedManagerKey,
} from './admin-key-crypto';
import { getManagerKeyId, type SessionKeyRecipient } from './session-crypto';
import {
  WAITING_FOR_SIGN_IN_MESSAGE,
  evaluateFingerprintVerification,
  fingerprintVerificationOutcome,
  planManagerKeyLoad,
  trustStateForDownloadedKeys,
  type KeyTrustStatus,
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

export type { KeyTrustStatus } from './key-trust-state';

export type DownloadedManagerKey = { managerIdentityId: string; publicKeyPem: string; keyId: string };

let cachedManagers: SessionKeyRecipient[] | undefined;

/** How often the token-waiting loop re-probes getApiToken() after SMS MFA. */
const TOKEN_WAIT_INTERVAL_MS = 1000;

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
        // successful load revalidates against the server list.
        if (cachedManagers?.length) {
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

  function verifyAdminPublicKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = extractFingerprints(fingerprintEntry);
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
    verifyAdminPublicKey,
    retryManagerKeyLoad,
    getUploadRecipients,
  };
}
