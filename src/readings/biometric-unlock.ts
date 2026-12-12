import {
  fromBase64Url,
  pemFromBytes,
  privateKeyBytesFromPem,
  toBase64Url,
} from './admin-key-crypto';

/**
 * Biometric unlock (#11): an additional, opt-in per-device proof that feeds
 * the SAME release point as `unlockWithPassphrase` in admin-key-crypto.ts.
 * Both proofs return the admin private-key PEM; the caller (AdminKeySetup)
 * then runs the same verifyAdminKeyPair check and owns the unlocked-key
 * lifecycle (lock now, timeout with #74). Enrollment is only possible with
 * an already-unlocked private key, so biometrics never bypass the passphrase
 * vault — they release a second, device-local copy of the same key material.
 *
 * Modes:
 * - 'prf': the private key is encrypted under a key derived (HKDF) from the
 *   WebAuthn PRF output. The authenticator only releases that output after
 *   successful user verification, so decryption is cryptographically gated
 *   by biometrics.
 * - 'assertion': the private key is encrypted under a random, non-exportable
 *   IndexedDB CryptoKey; a successful WebAuthn assertion with user
 *   verification required gates the app flow that uses that key. Honest
 *   limit: the key cannot be exported, but any script running in this origin
 *   could use it without biometrics, so this mode gates the UI flow rather
 *   than cryptographically enforcing biometrics. PRF is preferred when the
 *   platform authenticator supports it.
 *
 * The passkey, PRF output, and device key never leave this device/origin,
 * and nothing here is sent to the server. Revoking a device (#71) must call
 * `disableOnThisDevice()` here to wipe the local enrollment and device key.
 */

export type BiometricUnlockMode = 'prf' | 'assertion';

export type BiometricEnrollment = {
  version: 1;
  mode: BiometricUnlockMode;
  credentialId: string;
  ciphertext: string;
  iv: string;
  /** HKDF salt for PRF mode; null in assertion mode. */
  salt: string | null;
  /** Admin public-key fingerprint at enrollment time (scopes the record for #69). */
  publicKeyFingerprint: string | null;
  createdAt: string;
};

/** Per-device storage. The default browser adapter keeps the enrollment in
 * localStorage (this browser profile only) and the assertion-mode device key
 * as a non-exportable CryptoKey in IndexedDB. */
export interface BiometricDeviceStorage {
  getEnrollment(): Promise<BiometricEnrollment | undefined>;
  putEnrollment(enrollment: BiometricEnrollment): Promise<void>;
  clearEnrollment(): Promise<void>;
  getDeviceKey(): Promise<CryptoKey | undefined>;
  putDeviceKey(key: CryptoKey): Promise<void>;
  clearDeviceKey(): Promise<void>;
}

export type BiometricAuthenticator = {
  /** True only with a platform authenticator that supports user verification (Face ID / fingerprint). */
  isSupported(): Promise<boolean>;
  createCredential(): Promise<{ credentialId: string }>;
  assertCredential(input: {
    credentialId: string;
    /** When set, the authenticator should evaluate the WebAuthn PRF extension with this salt. */
    prfSalt?: Uint8Array<ArrayBuffer>;
  }): Promise<{ credentialId: string; prfOutput?: Uint8Array<ArrayBuffer> }>;
};

export type BiometricDeviceState =
  | { kind: 'unsupported' }
  | { kind: 'supported-not-enrolled' }
  | { kind: 'enrolled'; mode: BiometricUnlockMode; enrollment: BiometricEnrollment };

export class BiometricUnlockError extends Error {
  constructor(
    readonly kind: 'unsupported' | 'not-enrolled' | 'cancelled' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'BiometricUnlockError';
  }
}

const HKDF_INFO = new TextEncoder().encode('templog.admin-biometric-unlock.v1');
const PRF_SALT_BYTES = 16;
const IV_BYTES = 12;
const MIN_PRF_OUTPUT_BYTES = 16;

function assertSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new BiometricUnlockError('failed', 'This browser cannot use device encryption. Unlock with your passphrase.');
  }
  return subtle;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function isCancelled(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

function toBiometricError(error: unknown, fallbackMessage: string): BiometricUnlockError {
  if (error instanceof BiometricUnlockError) return error;
  if (isCancelled(error)) {
    return new BiometricUnlockError('cancelled', 'Biometric unlock was cancelled. You can unlock with your passphrase.');
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'NotSupportedError' || name === 'SecurityError') {
    return new BiometricUnlockError('unsupported', 'Biometric unlock is not available on this device or browser. You can keep unlocking with your passphrase.');
  }
  return new BiometricUnlockError('failed', fallbackMessage);
}

function isBiometricEnrollment(value: unknown): value is BiometricEnrollment {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<BiometricEnrollment>;
  return record.version === 1 &&
    (record.mode === 'prf' || record.mode === 'assertion') &&
    typeof record.credentialId === 'string' && record.credentialId.length > 0 &&
    typeof record.ciphertext === 'string' && record.ciphertext.length > 0 &&
    typeof record.iv === 'string' && record.iv.length > 0 &&
    (record.salt === null || typeof record.salt === 'string') &&
    (record.publicKeyFingerprint === null || typeof record.publicKeyFingerprint === 'string') &&
    typeof record.createdAt === 'string';
}

async function encryptWithKey(key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>): Promise<{ ciphertext: string; iv: string }> {
  const subtle = assertSubtle();
  const iv = randomBytes(IV_BYTES);
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return { ciphertext: toBase64Url(new Uint8Array(ciphertext)), iv: toBase64Url(iv) };
}

async function decryptWithKey(key: CryptoKey, ciphertext: string, iv: string): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = assertSubtle();
  const plaintext = await subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv) },
    key,
    fromBase64Url(ciphertext),
  );
  return new Uint8Array(plaintext);
}

async function deriveKeyFromPrfOutput(output: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const subtle = assertSubtle();
  const baseKey = await subtle.importKey('raw', output, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export type BiometricUnlockDeps = {
  authenticator: BiometricAuthenticator;
  storage: BiometricDeviceStorage;
};

/**
 * The biometric unlock seam. `enroll` and `unlock` take/return the same
 * private-key PEM as `unlockWithPassphrase`/`createPassphraseEnvelope`, so
 * #69 (per-manager identities) only changes what identity the enrollment is
 * scoped to, and #74 (lock timeout) owns the unlocked PEM lifecycle outside
 * this module. Neither proof bypasses the other.
 */
export function createBiometricUnlock(deps: BiometricUnlockDeps) {
  const { authenticator, storage } = deps;

  async function assertSupported(): Promise<void> {
    let supported = false;
    try {
      supported = await authenticator.isSupported();
    } catch {
      supported = false;
    }
    if (!supported) {
      throw new BiometricUnlockError('unsupported', 'Face ID or fingerprint unlock is not available on this device or browser. You can keep unlocking with your passphrase.');
    }
  }

  async function getEnrollment(): Promise<BiometricEnrollment | undefined> {
    try {
      const enrollment = await storage.getEnrollment();
      return enrollment && isBiometricEnrollment(enrollment) ? enrollment : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    /** Never throws: unsupported devices degrade to passphrase-only. */
    async getState(): Promise<BiometricDeviceState> {
      let supported = false;
      try {
        supported = await authenticator.isSupported();
      } catch {
        supported = false;
      }
      if (!supported) return { kind: 'unsupported' };
      const enrollment = await getEnrollment();
      if (!enrollment) return { kind: 'supported-not-enrolled' };
      return { kind: 'enrolled', mode: enrollment.mode, enrollment };
    },

    /**
     * Opt this device in. The caller must pass a private key that was just
     * released by `unlockWithPassphrase` (or setup/recovery); this module
     * never sees the passphrase and cannot unlock on its own. Re-enrolling
     * replaces the previous enrollment on this device.
     */
    async enroll(
      privateKeyPem: string,
      options?: { publicKeyFingerprint?: string | null },
    ): Promise<BiometricEnrollment> {
      await assertSupported();
      const subtle = assertSubtle();
      let privateKeyBytes: Uint8Array<ArrayBuffer>;
      try {
        privateKeyBytes = privateKeyBytesFromPem(privateKeyPem);
      } catch {
        throw new BiometricUnlockError('failed', 'Biometric unlock could not be enabled because the unlocked admin key is invalid. Unlock with your passphrase and try again.');
      }

      let credentialId: string;
      try {
        ({ credentialId } = await authenticator.createCredential());
      } catch (error) {
        throw toBiometricError(error, 'Biometric unlock could not be enabled on this device. Your passphrase still works as a fallback.');
      }

      // Prefer PRF: one extra assertion right after creation obtains the
      // secret the private key will be encrypted under. A cancellation here
      // aborts enrollment; any other failure (or a missing PRF result from an
      // authenticator without PRF support) falls back to assertion mode with
      // the same credential.
      const prfSalt = randomBytes(PRF_SALT_BYTES);
      let prfOutput: Uint8Array<ArrayBuffer> | undefined;
      try {
        const assertion = await authenticator.assertCredential({ credentialId, prfSalt });
        if (assertion.prfOutput && assertion.prfOutput.length >= MIN_PRF_OUTPUT_BYTES) {
          prfOutput = assertion.prfOutput;
        }
      } catch (error) {
        if (isCancelled(error)) {
          throw new BiometricUnlockError('cancelled', 'Biometric unlock was cancelled. You can unlock with your passphrase.');
        }
      }

      let enrollment: BiometricEnrollment;
      if (prfOutput) {
        const key = await deriveKeyFromPrfOutput(prfOutput, prfSalt);
        const encrypted = await encryptWithKey(key, privateKeyBytes);
        enrollment = {
          version: 1,
          mode: 'prf',
          credentialId,
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          salt: toBase64Url(prfSalt),
          publicKeyFingerprint: options?.publicKeyFingerprint ?? null,
          createdAt: new Date().toISOString(),
        };
      } else {
        // Assertion-gated mode: random non-exportable device key in
        // IndexedDB. See the module header for the honest limit of this mode.
        const deviceKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        try {
          await storage.putDeviceKey(deviceKey);
        } catch {
          throw new BiometricUnlockError('failed', 'This browser cannot store a device key for biometric unlock. Your passphrase still works as a fallback.');
        }
        const encrypted = await encryptWithKey(deviceKey, privateKeyBytes);
        enrollment = {
          version: 1,
          mode: 'assertion',
          credentialId,
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          salt: null,
          publicKeyFingerprint: options?.publicKeyFingerprint ?? null,
          createdAt: new Date().toISOString(),
        };
      }

      try {
        await storage.putEnrollment(enrollment);
      } catch {
        throw new BiometricUnlockError('failed', 'Biometric unlock could not be saved on this device. Your passphrase still works as a fallback.');
      }
      return enrollment;
    },

    /**
     * Release the same private-key PEM that `unlockWithPassphrase` returns.
     * Throws BiometricUnlockError (kind 'not-enrolled' | 'unsupported' |
     * 'cancelled' | 'failed') so the caller can always fall back to the
     * passphrase form; it never returns a partial or guessed key.
     */
    async unlock(): Promise<string> {
      await assertSupported();
      const enrollment = await getEnrollment();
      if (!enrollment) {
        throw new BiometricUnlockError('not-enrolled', 'Biometric unlock is not set up on this device. Unlock with your passphrase.');
      }

      try {
        if (enrollment.mode === 'prf') {
          if (!enrollment.salt) throw new Error('Missing PRF salt.');
          const assertion = await authenticator.assertCredential({
            credentialId: enrollment.credentialId,
            prfSalt: fromBase64Url(enrollment.salt),
          });
          if (!assertion.prfOutput || assertion.prfOutput.length < MIN_PRF_OUTPUT_BYTES) {
            throw new BiometricUnlockError('failed', 'This authenticator did not release a biometric secret. Unlock with your passphrase.');
          }
          const key = await deriveKeyFromPrfOutput(assertion.prfOutput, fromBase64Url(enrollment.salt));
          const plaintext = await decryptWithKey(key, enrollment.ciphertext, enrollment.iv);
          return pemFromBytes(plaintext, 'PRIVATE KEY');
        }

        // Assertion mode: user verification gates this flow, then the
        // non-exportable device key decrypts. The key is never exported.
        await authenticator.assertCredential({ credentialId: enrollment.credentialId });
        const deviceKey = await storage.getDeviceKey();
        if (!deviceKey) {
          throw new BiometricUnlockError('failed', 'Biometric unlock is no longer available on this device. Unlock with your passphrase.');
        }
        const plaintext = await decryptWithKey(deviceKey, enrollment.ciphertext, enrollment.iv);
        return pemFromBytes(plaintext, 'PRIVATE KEY');
      } catch (error) {
        // toBiometricError preserves BiometricUnlockError kinds/messages and
        // maps cancellations and decrypt failures to a passphrase fallback.
        throw toBiometricError(error, 'Biometric unlock did not complete. You can unlock with your passphrase.');
      }
    },

    /**
     * Opt this device out and wipe its biometric material. This is the hook
     * device revocation (#71) must call on a revoked device: it clears both
     * the enrollment record and the assertion-mode device key, so biometric
     * unlock stops working here even though the passphrase vault is intact.
     * Idempotent; safe to call when nothing is enrolled.
     */
    async disableOnThisDevice(): Promise<void> {
      const results = await Promise.allSettled([storage.clearEnrollment(), storage.clearDeviceKey()]);
      const failed = results.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
      if (failed) {
        throw new BiometricUnlockError('failed', 'Biometric unlock could not be turned off completely on this device. Unlock with your passphrase.');
      }
    },
  };
}

export type BiometricUnlock = ReturnType<typeof createBiometricUnlock>;

function bufferSourceToBytes(source: BufferSource): Uint8Array<ArrayBuffer> {
  return source instanceof ArrayBuffer
    ? new Uint8Array(source)
    : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}

/**
 * Browser WebAuthn adapter. The credential is a platform (device) passkey
 * scoped to this origin's RP ID, created only for enrollment on this device
 * and never sent to the server — it is a local unlock gate, not a login.
 * Every creation/assertion requires user verification, which is what makes
 * the platform prompt Face ID / fingerprint (or the device PIN fallback the
 * authenticator itself offers).
 */
export function createWebAuthnAuthenticator(): BiometricAuthenticator {
  function requireNavigator(): Navigator {
    if (typeof globalThis.navigator === 'undefined' || !globalThis.navigator.credentials) {
      throw new BiometricUnlockError('unsupported', 'Biometric unlock is not available on this device or browser. You can keep unlocking with your passphrase.');
    }
    return globalThis.navigator;
  }

  return {
    async isSupported(): Promise<boolean> {
      try {
        if (typeof globalThis.PublicKeyCredential === 'undefined') return false;
        if (!globalThis.isSecureContext) return false;
        return await globalThis.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      } catch {
        return false;
      }
    },

    async createCredential(): Promise<{ credentialId: string }> {
      const navigator = requireNavigator();
      let credential: PublicKeyCredential | null;
      try {
        credential = (await navigator.credentials.create({
          publicKey: {
            challenge: randomBytes(32),
            rp: { name: 'TempLog', id: globalThis.location.hostname },
            user: {
              id: randomBytes(16),
              name: 'admin',
              displayName: 'TempLog admin',
            },
            pubKeyCredParams: [
              { type: 'public-key', alg: -7 },
              { type: 'public-key', alg: -257 },
            ],
            authenticatorSelection: {
              authenticatorAttachment: 'platform',
              residentKey: 'preferred',
              userVerification: 'required',
            },
            timeout: 60_000,
            // Ask for PRF capability at creation where supported; ignored by
            // authenticators/browsers without it, which then use assertion mode.
            extensions: { prf: {} },
          },
        })) as unknown as PublicKeyCredential | null;
      } catch (error) {
        throw toBiometricError(error, 'Biometric unlock could not be enabled on this device. Your passphrase still works as a fallback.');
      }
      if (!credential) {
        throw new BiometricUnlockError('failed', 'Biometric unlock could not be enabled on this device. Your passphrase still works as a fallback.');
      }
      return { credentialId: toBase64Url(new Uint8Array(credential.rawId)) };
    },

    async assertCredential(input): Promise<{ credentialId: string; prfOutput?: Uint8Array<ArrayBuffer> }> {
      const navigator = requireNavigator();
      let credential: PublicKeyCredential | null;
      // The TS DOM lib models PRF `eval` with the output shape ({first,
      // second}); the WebAuthn spec input shape is {id: salt}. Cast to the
      // spec shape — browsers ignore extensions they do not support.
      const extensions = input.prfSalt
        ? ({ prf: { eval: { id: input.prfSalt } } } as unknown as AuthenticationExtensionsClientInputs)
        : undefined;
      try {
        credential = (await navigator.credentials.get({
          publicKey: {
            challenge: randomBytes(32),
            rpId: globalThis.location.hostname,
            allowCredentials: [{ type: 'public-key', id: fromBase64Url(input.credentialId) }],
            userVerification: 'required',
            timeout: 60_000,
            extensions,
          },
        })) as unknown as PublicKeyCredential | null;
      } catch (error) {
        throw toBiometricError(error, 'Biometric unlock did not complete. You can unlock with your passphrase.');
      }
      if (!credential) {
        throw new BiometricUnlockError('cancelled', 'Biometric unlock was cancelled. You can unlock with your passphrase.');
      }
      const first = credential.getClientExtensionResults().prf?.results?.first;
      return {
        credentialId: toBase64Url(new Uint8Array(credential.rawId)),
        prfOutput: first ? bufferSourceToBytes(first) : undefined,
      };
    },
  };
}

export const BIOMETRIC_ENROLLMENT_STORAGE_KEY = 'templog.admin-biometric-unlock';

const BIOMETRIC_DB_NAME = 'templog-biometric';
const BIOMETRIC_DB_VERSION = 1;
const BIOMETRIC_KEYS_STORE = 'device-keys';
const BIOMETRIC_DEVICE_KEY_ID = 'admin-unlock';

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Biometric device storage failed.'));
  });
}

function openBiometricDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BIOMETRIC_DB_NAME, BIOMETRIC_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BIOMETRIC_KEYS_STORE)) {
        db.createObjectStore(BIOMETRIC_KEYS_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Biometric device storage is unavailable.'));
  });
}

async function withBiometricStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openBiometricDatabase();
  try {
    const transaction = db.transaction(BIOMETRIC_KEYS_STORE, mode);
    const result = await run(transaction.objectStore(BIOMETRIC_KEYS_STORE));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Biometric device storage failed.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Biometric device storage was aborted.'));
    });
    return result;
  } finally {
    db.close();
  }
}

/**
 * Default per-device storage: the enrollment record (which contains only
 * AES-GCM ciphertext for the private key, never key material) lives in
 * localStorage, so it exists only in this browser profile on this device.
 * The assertion-mode device key is a non-exportable CryptoKey in IndexedDB.
 * If localStorage rejects writes (e.g. private browsing), the enrollment
 * falls back to memory for the page lifetime only.
 */
export function createBrowserBiometricDeviceStorage(): BiometricDeviceStorage {
  const memoryEnrollments = new Map<string, string>();

  function readEnrollmentJson(): string | undefined {
    try {
      const stored = globalThis.localStorage?.getItem(BIOMETRIC_ENROLLMENT_STORAGE_KEY);
      if (stored != null) return stored;
    } catch { /* fall through to the in-memory copy */ }
    return memoryEnrollments.get(BIOMETRIC_ENROLLMENT_STORAGE_KEY);
  }

  function writeEnrollmentJson(value: string): void {
    try {
      globalThis.localStorage?.setItem(BIOMETRIC_ENROLLMENT_STORAGE_KEY, value);
      memoryEnrollments.delete(BIOMETRIC_ENROLLMENT_STORAGE_KEY);
    } catch {
      memoryEnrollments.set(BIOMETRIC_ENROLLMENT_STORAGE_KEY, value);
    }
  }

  function removeEnrollmentJson(): void {
    memoryEnrollments.delete(BIOMETRIC_ENROLLMENT_STORAGE_KEY);
    try {
      globalThis.localStorage?.removeItem(BIOMETRIC_ENROLLMENT_STORAGE_KEY);
    } catch { /* memory copy already removed */ }
  }

  return {
    async getEnrollment() {
      const raw = readEnrollmentJson();
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as unknown;
        return isBiometricEnrollment(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    },
    async putEnrollment(enrollment) {
      writeEnrollmentJson(JSON.stringify(enrollment));
    },
    async clearEnrollment() {
      removeEnrollmentJson();
    },
    async getDeviceKey() {
      if (typeof globalThis.indexedDB === 'undefined') return undefined;
      const record = await withBiometricStore('readonly', (store) =>
        idbRequest(store.get(BIOMETRIC_DEVICE_KEY_ID) as IDBRequest<{ id: string; key: CryptoKey } | undefined>));
      return record?.key;
    },
    async putDeviceKey(key) {
      if (typeof globalThis.indexedDB === 'undefined') {
        throw new Error('IndexedDB is unavailable for the biometric device key.');
      }
      await withBiometricStore('readwrite', async (store) => {
        await idbRequest(store.put({ id: BIOMETRIC_DEVICE_KEY_ID, key }));
      });
    },
    async clearDeviceKey() {
      if (typeof globalThis.indexedDB === 'undefined') return;
      await withBiometricStore('readwrite', async (store) => {
        await idbRequest(store.delete(BIOMETRIC_DEVICE_KEY_ID));
      });
    },
  };
}


