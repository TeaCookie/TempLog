import React from 'react';
import { getApiToken } from '../auth';
import { AdminReadings } from './AdminReadings';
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

function AdminPublicKeyFingerprint({ publicKeyPem }: { publicKeyPem: string }) {
  const [fingerprint, setFingerprint] = React.useState('');
  React.useEffect(() => {
    let active = true;
    void getPublicKeyFingerprint(publicKeyPem)
      .then((value) => { if (active) setFingerprint(value); })
      .catch(() => { if (active) setFingerprint('Could not calculate fingerprint.'); });
    return () => { active = false; };
  }, [publicKeyPem]);
  return (
    <div className="key-fingerprint">
      <p>Share this SHA-256 fingerprint with recorder users. Each recorder device must compare the full set of manager fingerprints with the values on their device before recording.</p>
      <code aria-label="Admin public key fingerprint">{fingerprint || 'Calculating fingerprint…'}</code>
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

async function requireSuccess(response: Response, fallback: string): Promise<void> {
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? fallback);
}

export function AdminKeySetup() {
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
    if (passphrase.length < 12) { setStatus('Use a passphrase with at least 12 characters.'); return; }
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
      setPrivateKeyPem(privatePem);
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
  async function acceptUnlockedPrivateKey(unlocked: string) {
    if (!storedKey) return;
    await verifyAdminKeyPair(storedKey.publicKeyPem, unlocked);
    setPrivateKeyPem(unlocked);
    setPassphrase('');
    setStatus('Admin key unlocked on this device.');
  }

  function unlockFailureMessage(error: unknown): string {
    if (error instanceof Error && error.message.includes('does not match')) return error.message;
    if (error instanceof BiometricUnlockError) return error.message;
    return 'Could not unlock the admin key. Check your passphrase and try again.';
  }

  async function unlockKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!storedKey) return;
    setBusy(true);
    setStatus('Unlocking admin key…');
    try {
      const unlocked = await unlockWithPassphrase(storedKey, passphrase);
      await acceptUnlockedPrivateKey(unlocked);
    } catch (error) {
      setStatus(unlockFailureMessage(error));
    } finally { setBusy(false); }
  }

  async function unlockWithBiometrics() {
    if (!storedKey) return;
    setBusy(true);
    setStatus('Waiting for Face ID or fingerprint…');
    try {
      const unlocked = await biometricUnlock.unlock();
      await acceptUnlockedPrivateKey(unlocked);
    } catch (error) {
      // The passphrase form stays available below as the fallback.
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

  async function recoverKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!storedKey?.recoveryEncryptedPrivateKey || !storedKey.recoverySalt ||
      !storedKey.recoveryIv || !storedKey.recoveryKdfIterations) {
      setStatus('A recovery key has not been configured for this admin key.');
      return;
    }
    if (newPassphrase.length < 12) { setStatus('Use a new passphrase with at least 12 characters.'); return; }
    if (newPassphrase !== newConfirmation) { setStatus('The new passphrases do not match.'); return; }
    setBusy(true);
    setStatus('Recovering and re-protecting the admin key…');
    try {
      const recoveryEnvelope: KeyEnvelope = {
        encryptedPrivateKey: storedKey.recoveryEncryptedPrivateKey,
        salt: storedKey.recoverySalt,
        iv: storedKey.recoveryIv,
        kdfIterations: storedKey.recoveryKdfIterations,
      };
      const recoveredPrivateKey = await unlockWithRecoveryKey(recoveryEnvelope, recoveryInput.trim());
      await verifyAdminKeyPair(storedKey.publicKeyPem, recoveredPrivateKey);
      const passphraseEnvelope = await createPassphraseEnvelope(recoveredPrivateKey, newPassphrase);
      const response = await apiRequest('/api/readings/manager-identity/passphrase', jsonBody(passphraseEnvelope));
      await requireSuccess(response, 'Could not update the admin passphrase.');
      setStoredKey({ ...storedKey, ...passphraseEnvelope });
      setPrivateKeyPem(recoveredPrivateKey);
      setRecoveryInput('');
      setNewPassphrase('');
      setNewConfirmation('');
      setShowRecovery(false);
      setStatus('Admin key recovered. Your new passphrase is now active.');
    } catch (error) {
      setStatus(error instanceof Error && error.message.includes('does not match')
        ? error.message
        : 'Recovery failed. Check the printed recovery key and try again.');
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
    setPrivateKeyPem('');
    setStatus('Admin key locked.');
  }

  if (checkingKey || keyLoadFailed) {
    return (
      <section className="admin-key" aria-label="Admin key vault">
        <h2>Admin encryption key</h2>
        <p role="status">{status}</p>
      </section>
    );
  }

  if (recoveryKeyToPrint) {
    return (
      <section className="admin-key recovery-print" aria-labelledby="recovery-key-title">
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
    return (
      <section className="admin-key" aria-label="Admin key vault">
        <p role="status">{status}</p>
        {storedKey && <AdminPublicKeyFingerprint publicKeyPem={storedKey.publicKeyPem} />}
        <button type="button" onClick={lockKey}>Lock admin key</button>
        <p>{storedKey?.recoveryEncryptedPrivateKey
          ? 'A printed recovery key is configured. You can replace it if you need a fresh copy.'
          : 'No printed recovery key is configured yet. Create one before relying on this device as your only way to access historical readings.'}</p>
        <button type="button" disabled={busy} onClick={() => void createOrReplaceRecoveryKey()}>
          {storedKey?.recoveryEncryptedPrivateKey ? 'Generate replacement recovery key' : 'Generate printed recovery key'}
        </button>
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
        <AdminReadings privateKeyPem={privateKeyPem} managerIdentityId={storedKey?.managerIdentityId} />
      </section>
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
                <button type="submit" disabled={busy}>{busy ? 'Unlocking…' : 'Unlock admin key'}</button>
              </form>
              {biometricState?.kind === 'enrolled' && (
                <button type="button" disabled={busy} onClick={() => void unlockWithBiometrics()}>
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
              <label htmlFor="admin-recovery-new-passphrase">Create a new admin key passphrase</label>
              <input id="admin-recovery-new-passphrase" type="password" autoComplete="new-password"
                minLength={12} value={newPassphrase} onChange={(event) => setNewPassphrase(event.target.value)} required />
              <label htmlFor="admin-recovery-confirm-passphrase">Confirm new passphrase</label>
              <input id="admin-recovery-confirm-passphrase" type="password" autoComplete="new-password"
                minLength={12} value={newConfirmation} onChange={(event) => setNewConfirmation(event.target.value)} required />
              <button type="submit" disabled={busy}>{busy ? 'Recovering…' : 'Recover admin key'}</button>
              <button type="button" disabled={busy} onClick={() => { setShowRecovery(false); setRecoveryInput(''); setNewPassphrase(''); setNewConfirmation(''); }}>
                Cancel recovery
              </button>
            </form>
          )}
        </>
      ) : (
        <form onSubmit={(event) => void setupKey(event)}>
          <label htmlFor="admin-key-new-passphrase">Create a separate admin key passphrase</label>
          <input id="admin-key-new-passphrase" type="password" autoComplete="new-password"
            value={passphrase} onChange={(event) => setPassphrase(event.target.value)} minLength={12} required />
          <label htmlFor="admin-key-confirm-passphrase">Confirm passphrase</label>
          <input id="admin-key-confirm-passphrase" type="password" autoComplete="new-password"
            value={confirmation} onChange={(event) => setConfirmation(event.target.value)} minLength={12} required />
          <button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create admin key'}</button>
        </form>
      )}
      <p role="status">{status}</p>
    </section>
  );
}
