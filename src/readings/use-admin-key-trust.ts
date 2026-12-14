import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY,
  extractFingerprints,
  fingerprintSetMatches,
  normalizeFingerprint,
  parsePinnedManagerKeys,
  pinnedManagerKeysMatch,
  serializePinnedManagerKeys,
  type PinnedManagerKey,
} from './admin-key-crypto';
import { getManagerKeyId, type SessionKeyRecipient } from './session-crypto';

/**
 * Manager public-key trust for the recorder form (issue #68 extraction,
 * updated for multi-manager envelope v2 in #69). Owns the full-set
 * fingerprint verification flow and the upload-recipients lookup that
 * session encryption depends on; the session hook only calls
 * `getUploadRecipients(token)`. When verification is not required, the
 * downloaded manager list is cached for the app session.
 */

export type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

export type DownloadedManagerKey = { managerIdentityId: string; publicKeyPem: string; keyId: string };

let cachedManagers: SessionKeyRecipient[] | undefined;

export function useAdminKeyTrust(requireKeyVerification: boolean) {
  const [managers, setManagers] = useState<DownloadedManagerKey[]>([]);
  const [fingerprintEntry, setFingerprintEntry] = useState('');
  const [keyTrustStatus, setKeyTrustStatus] = useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = useState('');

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
        const token = await getApiToken();
        if (!token) throw new Error('Sign-in is required to verify the manager key.');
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
        const pinned = parsePinnedManagerKeys(localStorage.getItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY));
        const legacyPinned = localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        if (pinned.length) {
          if (pinnedManagerKeysMatch(pinned, downloaded)) {
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device has already verified the full manager fingerprint set.');
          } else {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The manager fingerprint set offered by the server has changed since this device trusted it. Get the new set from your managers through a separate trusted channel and enter it below. If nobody told you about a change, stop and contact your manager before continuing.');
          }
        } else {
          setKeyTrustStatus('unverified');
          setKeyTrustMessage(legacyPinned
            ? 'This device verified a single manager key previously. Get the full current fingerprint set from your managers through a separate trusted channel, then enter every value below.'
            : 'Get the full manager fingerprint set from your managers through a separate trusted channel, then enter every value below.');
        }
      } catch (error) {
        if (!active) return;
        setKeyTrustStatus('error');
        setKeyTrustMessage(error instanceof Error ? error.message : 'Could not verify the manager public key.');
      }
    })();
    return () => { active = false; };
  }, [requireKeyVerification]);

  function verifyAdminPublicKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = extractFingerprints(fingerprintEntry);
    const current: PinnedManagerKey[] = managers.map(manager => ({
      managerIdentityId: manager.managerIdentityId, keyId: manager.keyId,
    }));
    if (!fingerprintSetMatches(entered, current.map(manager => manager.keyId))) {
      setKeyTrustMessage('The entered fingerprints do not match the full manager set offered by the server. Check the values your manager gave you and try again. Do not copy fingerprints from this device: that would prove nothing.');
      return;
    }
    try {
      localStorage.setItem(MANAGER_PUBLIC_KEY_PINNED_SET_STORAGE_KEY, serializePinnedManagerKeys(current));
      localStorage.removeItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('The full manager fingerprint set verified and saved on this device.');
      setFingerprintEntry('');
    } catch {
      setKeyTrustStatus('error');
      setKeyTrustMessage('This browser could not save the verified fingerprints. Enable site storage before recording.');
    }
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
    getUploadRecipients,
  };
}
