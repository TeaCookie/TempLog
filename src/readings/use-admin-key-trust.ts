import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  getPublicKeyFingerprint,
  normalizeFingerprint,
} from './admin-key-crypto';

/**
 * Manager public-key trust for the recorder form (issue #68 extraction).
 * Owns the fingerprint verification flow and the upload-key lookup that
 * session encryption depends on; the session hook only calls
 * `getUploadKey(token)`. When verification is not required, the downloaded
 * key is cached for the app session exactly as before.
 */

export type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

let cachedAdminPublicKey: string | undefined;

export function useAdminKeyTrust(requireKeyVerification: boolean) {
  const [adminPublicKey, setAdminPublicKey] = useState('');
  const [keyFingerprint, setKeyFingerprint] = useState('');
  const [fingerprintEntry, setFingerprintEntry] = useState('');
  const [keyTrustStatus, setKeyTrustStatus] = useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = useState('');

  // Latest trust state for the stable getUploadKey callback below.
  const adminPublicKeyRef = useRef(adminPublicKey);
  adminPublicKeyRef.current = adminPublicKey;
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
        const result = await response.json() as { publicKeyPem?: string; error?: string };
        if (!response.ok || !result.publicKeyPem) {
          throw new Error(result.error ?? 'The manager encryption key is not available.');
        }
        const fingerprint = await getPublicKeyFingerprint(result.publicKeyPem);
        if (!active) return;
        setAdminPublicKey(result.publicKeyPem);
        setKeyFingerprint(fingerprint);
        const pinnedFingerprint = localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        if (pinnedFingerprint) {
          if (normalizeFingerprint(pinnedFingerprint) === normalizeFingerprint(fingerprint)) {
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device has already verified the manager public key.');
          } else {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The downloaded key differs from the key previously trusted on this device. Stop and confirm the new fingerprint with the manager before continuing.');
          }
        } else {
          setKeyTrustStatus('unverified');
          setKeyTrustMessage('Compare this fingerprint with the one shown on the manager dashboard before trusting this device.');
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
    const entered = normalizeFingerprint(fingerprintEntry);
    if (entered.length !== 64 || entered !== normalizeFingerprint(keyFingerprint)) {
      setKeyTrustMessage('The fingerprints do not match. Check the value on the manager dashboard and try again.');
      return;
    }
    try {
      localStorage.setItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY, entered);
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('Manager public key verified and saved on this device.');
      setFingerprintEntry('');
    } catch {
      setKeyTrustStatus('error');
      setKeyTrustMessage('This browser could not save the verified fingerprint. Enable site storage before recording.');
    }
  }

  const getUploadKey = useCallback(async (token: string): Promise<string> => {
    if (requireKeyVerification) {
      if (keyTrustStatusRef.current !== 'trusted' || !adminPublicKeyRef.current) throw new Error('Verify the manager public key fingerprint before recording.');
      return adminPublicKeyRef.current;
    }
    if (cachedAdminPublicKey) return cachedAdminPublicKey;
    const response = await fetch('/api/readings/public-key', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    const result = await response.json() as { publicKeyPem?: string; error?: string };
    if (!response.ok || !result.publicKeyPem) throw new Error(result.error ?? 'The manager encryption key is not available.');
    cachedAdminPublicKey = result.publicKeyPem; return result.publicKeyPem;
  }, [requireKeyVerification]);

  return {
    adminPublicKey,
    keyFingerprint,
    fingerprintEntry,
    setFingerprintEntry,
    keyTrustStatus,
    keyTrustMessage,
    verifyAdminPublicKey,
    getUploadKey,
  };
}
