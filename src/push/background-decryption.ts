import { fromBase64Url, pemFromBytes, privateKeyBytesFromPem, toBase64Url } from '../readings/admin-key-crypto';
import { isValidReadingLimits, type ReadingLimits } from './out-of-range';

/**
 * Opt-in background decryption material for the new-upload alert (#33).
 *
 * On a manager device that opts in, the unlocked admin private key is
 * copied once into device-local storage encrypted under a random
 * non-exportable IndexedDB AES-GCM key, together with the device's reading
 * limits. The service worker can then decrypt that copy without opening
 * the app, fetch the new session's opaque envelope, decrypt it locally,
 * and count out-of-range readings. Without this enrollment the worker
 * shows only the generic "a session arrived" notice.
 *
 * Honest limit (same as biometric assertion mode in
 * src/readings/biometric-unlock.ts): the device key cannot be exported,
 * but any script running in this origin while the app is closed through
 * the worker could use it. Enrollment therefore requires the already
 * unlocked admin key (passphrase or biometrics first), is per device, and
 * turning it off wipes both the key and the encrypted copy. The copy's
 * limits are refreshed by updateBackgroundLimits; unit types and limits
 * themselves are owned by issue #29.
 *
 * Storage layout is shared with public/service-worker.js: database
 * `templog-push-background`, store `keys` (keyPath `id`) holding
 * { id: 'device-key', key } and
 * { id: 'record', ciphertext, iv, limits, enrolledAt }.
 */

export const BACKGROUND_DB_NAME = 'templog-push-background';
export const BACKGROUND_DB_VERSION = 1;
export const BACKGROUND_STORE = 'keys';
export const BACKGROUND_DEVICE_KEY_ID = 'device-key';
export const BACKGROUND_RECORD_ID = 'record';

export type BackgroundRecord = {
  ciphertext: string;
  iv: string;
  limits: ReadingLimits;
  enrolledAt: string;
};

export interface BackgroundDecryptionStorage {
  getDeviceKey(): Promise<CryptoKey | undefined>;
  putDeviceKey(key: CryptoKey): Promise<void>;
  getRecord(): Promise<BackgroundRecord | undefined>;
  putRecord(record: BackgroundRecord): Promise<void>;
  clearAll(): Promise<void>;
}

const IV_BYTES = 12;

function assertSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('This browser cannot store background decryption material.');
  return subtle;
}

function isBackgroundRecord(value: unknown): value is BackgroundRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<BackgroundRecord>;
  return typeof record.ciphertext === 'string' && record.ciphertext.length > 0 &&
    typeof record.iv === 'string' && record.iv.length > 0 &&
    isValidReadingLimits(record.limits) &&
    typeof record.enrolledAt === 'string';
}

async function decryptRecordWithKey(key: CryptoKey, record: BackgroundRecord): Promise<string> {
  const plaintext = await assertSubtle().decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(record.iv) },
    key,
    fromBase64Url(record.ciphertext),
  );
  return pemFromBytes(new Uint8Array(plaintext), 'PRIVATE KEY');
}

export function createBackgroundDecryption(storage: BackgroundDecryptionStorage) {
  return {
    /** True when this device holds enrolled background decryption material. */
    async isEnrolled(): Promise<boolean> {
      try {
        const [key, record] = await Promise.all([storage.getDeviceKey(), storage.getRecord()]);
        return !!key && !key.extractable && !!record && isBackgroundRecord(record);
      } catch {
        return false;
      }
    },

    async getLimits(): Promise<ReadingLimits | undefined> {
      try {
        const record = await storage.getRecord();
        return record && isBackgroundRecord(record) ? record.limits : undefined;
      } catch {
        return undefined;
      }
    },

    /**
     * Opt this device in. `privateKeyPem` must be the admin key released by
     * passphrase or biometric unlock on this device; it is encrypted under
     * a fresh non-exportable device key and never sent to the server.
     * Re-enrolling replaces the previous material.
     */
    async enroll(privateKeyPem: string, limits: ReadingLimits): Promise<void> {
      if (!isValidReadingLimits(limits)) {
        throw new Error('Background limits are invalid. Check the row ranges and try again.');
      }
      const subtle = assertSubtle();
      let keyBytes: Uint8Array<ArrayBuffer>;
      try {
        keyBytes = privateKeyBytesFromPem(privateKeyPem);
        // Base64-shaped text is not enough: the bytes must import as the
        // RSA private key the worker will later use to unwrap sessions.
        await subtle.importKey('pkcs8', keyBytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
      } catch {
        throw new Error('Background checks need the unlocked admin key. Unlock with your passphrase and try again.');
      }
      const deviceKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, deviceKey, keyBytes);
      await storage.putDeviceKey(deviceKey);
      await storage.putRecord({
        ciphertext: toBase64Url(new Uint8Array(ciphertext)),
        iv: toBase64Url(iv),
        limits,
        enrolledAt: new Date().toISOString(),
      });
    },

    /** Replace only the stored limits, keeping the enrolled key copy. */
    async updateLimits(limits: ReadingLimits): Promise<void> {
      if (!isValidReadingLimits(limits)) {
        throw new Error('Background limits are invalid. Check the row ranges and try again.');
      }
      const record = await storage.getRecord();
      if (!record || !isBackgroundRecord(record)) {
        throw new Error('Background checks are not enrolled on this device yet.');
      }
      await storage.putRecord({ ...record, limits });
    },

    /** Release the stored admin private key PEM (page-side consumers/tests). */
    async decryptManagerKey(): Promise<string> {
      const [key, record] = await Promise.all([storage.getDeviceKey(), storage.getRecord()]);
      if (!key || !record || !isBackgroundRecord(record)) {
        throw new Error('Background checks are not enrolled on this device.');
      }
      return decryptRecordWithKey(key, record);
    },

    /** Opt this device out and wipe the key and encrypted copy. Idempotent. */
    async clear(): Promise<void> {
      await storage.clearAll();
    },
  };
}

export type BackgroundDecryption = ReturnType<typeof createBackgroundDecryption>;

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Background decryption storage failed.'));
  });
}

function openBackgroundDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKGROUND_DB_NAME, BACKGROUND_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BACKGROUND_STORE)) {
        db.createObjectStore(BACKGROUND_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Background decryption storage is unavailable.'));
  });
}

async function withBackgroundStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openBackgroundDatabase();
  try {
    const transaction = db.transaction(BACKGROUND_STORE, mode);
    const result = await run(transaction.objectStore(BACKGROUND_STORE));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Background decryption storage was aborted.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Background decryption storage was aborted.'));
    });
    return result;
  } finally {
    db.close();
  }
}

export function createBrowserBackgroundDecryptionStorage(): BackgroundDecryptionStorage {
  return {
    async getDeviceKey() {
      const record = await withBackgroundStore('readonly', store =>
        idbRequest(store.get(BACKGROUND_DEVICE_KEY_ID) as IDBRequest<{ id: string; key: CryptoKey } | undefined>));
      return record?.key;
    },
    async putDeviceKey(key) {
      await withBackgroundStore('readwrite', async store => {
        await idbRequest(store.put({ id: BACKGROUND_DEVICE_KEY_ID, key }));
      });
    },
    async getRecord() {
      const record = await withBackgroundStore('readonly', store =>
        idbRequest(store.get(BACKGROUND_RECORD_ID) as IDBRequest<({ id: string } & BackgroundRecord) | undefined>));
      if (!record) return undefined;
      const { id: _id, ...rest } = record;
      return rest;
    },
    async putRecord(record) {
      await withBackgroundStore('readwrite', async store => {
        await idbRequest(store.put({ id: BACKGROUND_RECORD_ID, ...record }));
      });
    },
    async clearAll() {
      await withBackgroundStore('readwrite', async store => {
        await idbRequest(store.delete(BACKGROUND_DEVICE_KEY_ID));
        await idbRequest(store.delete(BACKGROUND_RECORD_ID));
      });
    },
  };
}

export function createBrowserBackgroundDecryption(): BackgroundDecryption {
  return createBackgroundDecryption(createBrowserBackgroundDecryptionStorage());
}
