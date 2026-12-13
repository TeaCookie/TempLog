import { fromBase64Url, toBase64Url, type EncryptedSession } from './session-crypto';

export type ReadingField = 'temp' | 'product';
export type CellChange = { state: 'value'; value: number; recordedAt: string } | { state: 'empty'; recordedAt: string };
export type RecordedCell =
  | { state: 'value'; value: number; history: CellChange[] }
  | { state: 'empty'; history: CellChange[] };
export type LocalCells = Array<Partial<Record<ReadingField, RecordedCell>>>;

export type LocalSessionState = {
  version: 1;
  sessionId: string;
  deviceId: string;
  hourSlot: string;
  deadline: string;
  cells: LocalCells;
  snapshotVersion: number;
  lastSyncedVersion: number;
  // Version the server last rejected with a stale/conflict 409. Retrying the
  // identical snapshot can never succeed, so sync pauses for this version
  // (local readings stay on the device) until a new commit bumps past it.
  syncBlockedVersion?: number;
  finishRequested: boolean;
  pendingEnvelope: EncryptedSession | null;
  syncedEnvelope: EncryptedSession | null;
};

export type StoredLocalSnapshot = { iv: string; ciphertext: string; snapshotVersion: number };

/**
 * Pure offline-queue transitions (#21). Recording is local-first: a commit
 * persists through the encrypted store before any network call, so it
 * works with no signal after the online creation handshake and survives
 * reloads on the registered device (the persisted non-exportable device
 * key decrypts the snapshot; no reauthentication is needed to resume).
 *
 * `commitLocalCells` bumps the monotonic snapshot version, drops the
 * pending envelope (the next sync re-encrypts the complete replacement),
 * and clears any server-blocked version so sync resumes. It refuses a
 * finished session: once Finish is queued the local copy is sealed until
 * the server acks and the copy is wiped.
 */
export function commitLocalCells(state: LocalSessionState, cells: LocalCells): LocalSessionState {
  if (state.finishRequested) {
    throw new Error('This session is finished on this phone and waiting to upload.');
  }
  return {
    ...state,
    cells,
    snapshotVersion: state.snapshotVersion + 1,
    pendingEnvelope: null,
    syncBlockedVersion: undefined,
  };
}

/**
 * Queue Finish locally (#21, spec Section 5.3): seals the session against
 * further edits and leaves the finalize request persisted for retry. The
 * snapshot version is unchanged ΓÇö finalization carries the same complete
 * snapshot ΓÇö and queuing twice is a no-op in effect.
 */
export function queueLocalFinish(state: LocalSessionState): LocalSessionState {
  return { ...state, finishRequested: true };
}

export interface LocalSessionStorageAdapter {
  getDeviceKey(deviceId: string): Promise<CryptoKey | undefined>;
  putDeviceKey(deviceId: string, key: CryptoKey): Promise<void>;
  getSnapshot(deviceId: string): Promise<StoredLocalSnapshot | undefined>;
  putSnapshot(deviceId: string, snapshot: StoredLocalSnapshot): Promise<void>;
  deleteSnapshot(deviceId: string): Promise<void>;
}

export class UnsupportedLocalSessionStorageError extends Error {
  constructor() {
    super('This browser cannot encrypt local session data. Update your browser to continue.');
  }
}

const ROW_COUNT = 50;
const IV_BYTES = 12;

function assertSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new UnsupportedLocalSessionStorageError();
  return subtle;
}

export async function encryptLocalStateWithKey(key: CryptoKey, state: LocalSessionState): Promise<StoredLocalSnapshot> {
  const subtle = assertSubtle();
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(state));
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return { iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)), snapshotVersion: state.snapshotVersion };
}

function isLocalSessionState(value: unknown): value is LocalSessionState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<LocalSessionState>;
  return state.version === 1 &&
    typeof state.sessionId === 'string' && state.sessionId.length > 0 &&
    typeof state.deviceId === 'string' && state.deviceId.length > 0 &&
    typeof state.hourSlot === 'string' && !Number.isNaN(Date.parse(state.hourSlot)) &&
    typeof state.deadline === 'string' && !Number.isNaN(Date.parse(state.deadline)) &&
    Array.isArray(state.cells) && state.cells.length === ROW_COUNT &&
    Number.isInteger(state.snapshotVersion) && (state.snapshotVersion as number) >= 0 &&
    Number.isInteger(state.lastSyncedVersion) && (state.lastSyncedVersion as number) >= 0 &&
    (state.syncBlockedVersion === undefined || (Number.isInteger(state.syncBlockedVersion) && (state.syncBlockedVersion as number) >= 0)) &&
    typeof state.finishRequested === 'boolean' &&
    (state.syncedEnvelope === null || (typeof state.syncedEnvelope === 'object' && state.syncedEnvelope !== null));
}

export async function decryptLocalStateWithKey(key: CryptoKey, stored: StoredLocalSnapshot): Promise<LocalSessionState> {
  const subtle = assertSubtle();
  const plaintext = await subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(stored.iv) },
    key,
    fromBase64Url(stored.ciphertext),
  );
  const state = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
  if (!isLocalSessionState(state)) throw new Error('Stored local session data is invalid.');
  return state;
}

/**
 * Complete-replacement snapshot payload uploaded to the server. Changes made
 * at or after the session deadline never enter the payload: each cell keeps
 * only its in-window history, and its current state falls back to the last
 * in-window change (or not-recorded when there is none).
 */
export type SnapshotPayloadCell =
  | { state: 'value'; value: number; history: CellChange[] }
  | { state: 'empty'; history: CellChange[] }
  | { state: 'not-recorded'; history: [] };

export function filterCellToWindow(cell: RecordedCell | undefined, deadlineMs: number): SnapshotPayloadCell {
  const history = (cell?.history ?? []).filter(change => {
    const at = Date.parse(change.recordedAt);
    return !Number.isNaN(at) && at < deadlineMs;
  });
  const last = history[history.length - 1];
  if (!last) return { state: 'not-recorded', history: [] };
  return last.state === 'value'
    ? { state: 'value', value: last.value, history }
    : { state: 'empty', history };
}

export function buildSnapshotPayload(state: LocalSessionState) {
  const deadlineMs = Date.parse(state.deadline);
  const rows = state.cells.map((row, index) => ({
    number: index + 1,
    temp: filterCellToWindow(row.temp, deadlineMs),
    product: filterCellToWindow(row.product, deadlineMs),
  }));
  return { version: 1 as const, hourSlot: state.hourSlot, rows };
}

/**
 * Registration feature test for encrypted local storage: WebCrypto must
 * produce a non-exportable AES-GCM-256 key that survives a store/read round
 * trip through the adapter and can encrypt/decrypt a probe message.
 * Returns false (never throws) when any part is unsupported.
 */
export async function probeLocalSessionStorage(adapter: LocalSessionStorageAdapter, deviceId: string): Promise<boolean> {
  try {
    const subtle = assertSubtle();
    const existing = await adapter.getDeviceKey(deviceId);
    const key = existing ?? await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    if (!existing) await adapter.putDeviceKey(deviceId, key);
    const stored = await adapter.getDeviceKey(deviceId);
    if (!stored || stored.extractable) return false;
    if (!stored.usages.includes('encrypt') || !stored.usages.includes('decrypt')) return false;
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const probe = new TextEncoder().encode('templog-storage-probe');
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, stored, probe);
    const roundTrip = await subtle.decrypt({ name: 'AES-GCM', iv }, stored, ciphertext);
    return new TextDecoder().decode(roundTrip) === 'templog-storage-probe';
  } catch {
    return false;
  }
}

const PROBE_DEVICE_ID = '00000000-0000-4000-8000-000000000001';

/** Browser probe used at recorder registration/startup; false means the
 *  update-browser path with no plaintext or exportable fallback. */
export async function probeBrowserLocalSessionStorage(): Promise<boolean> {
  if (typeof globalThis.indexedDB === 'undefined') return false;
  try {
    assertSubtle();
  } catch {
    return false;
  }
  return probeLocalSessionStorage(createIndexedDbLocalSessionStorageAdapter(), PROBE_DEVICE_ID);
}

export type LocalSessionStore = {
  load(deviceId: string): Promise<LocalSessionState | null>;
  save(deviceId: string, state: LocalSessionState): Promise<void>;
  clear(deviceId: string): Promise<void>;
};

export function createLocalSessionStore(adapter: LocalSessionStorageAdapter): LocalSessionStore {
  const subtle = assertSubtle();
  let keyPromise: Promise<CryptoKey> | undefined;
  async function ensureDeviceKey(deviceId: string): Promise<CryptoKey> {
    const existing = await adapter.getDeviceKey(deviceId);
    if (existing) return existing;
    keyPromise ??= subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      .then(async key => {
        await adapter.putDeviceKey(deviceId, key);
        // Feature-test CryptoKey persistence: a browser that silently drops
        // the stored key must fail closed, never fall back to plaintext.
        const stored = await adapter.getDeviceKey(deviceId);
        if (!stored || stored.extractable) throw new UnsupportedLocalSessionStorageError();
        return stored;
      });
    try {
      return await keyPromise;
    } finally {
      keyPromise = undefined;
    }
  }
  return {
    async load(deviceId) {
      const key = await adapter.getDeviceKey(deviceId);
      if (!key) return null;
      const snapshot = await adapter.getSnapshot(deviceId);
      if (!snapshot) return null;
      return decryptLocalStateWithKey(key, snapshot);
    },
    async save(deviceId, state) {
      const key = await ensureDeviceKey(deviceId);
      const snapshot = await encryptLocalStateWithKey(key, state);
      await adapter.putSnapshot(deviceId, snapshot);
    },
    async clear(deviceId) {
      await adapter.deleteSnapshot(deviceId);
    },
  };
}

const DB_NAME = 'templog-local';
const DB_VERSION = 1;
const KEYS_STORE = 'device-keys';
const SNAPSHOTS_STORE = 'snapshots';

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local session storage failed.'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEYS_STORE)) db.createObjectStore(KEYS_STORE, { keyPath: 'deviceId' });
      if (!db.objectStoreNames.contains(SNAPSHOTS_STORE)) db.createObjectStore(SNAPSHOTS_STORE, { keyPath: 'deviceId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local session storage is unavailable.'));
  });
}

async function withStore<T>(storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(storeName, mode);
    const result = await run(transaction.objectStore(storeName));
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Local session storage failed.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Local session storage was aborted.'));
    });
    return result;
  } finally {
    db.close();
  }
}

export function createIndexedDbLocalSessionStorageAdapter(): LocalSessionStorageAdapter {
  return {
    async getDeviceKey(deviceId) {
      const record = await withStore(KEYS_STORE, 'readonly', store =>
        idbRequest(store.get(deviceId) as IDBRequest<{ deviceId: string; key: CryptoKey } | undefined>));
      return record?.key;
    },
    async putDeviceKey(deviceId, key) {
      await withStore(KEYS_STORE, 'readwrite', async store => {
        await idbRequest(store.put({ deviceId, key }));
      });
    },
    async getSnapshot(deviceId) {
      const record = await withStore(SNAPSHOTS_STORE, 'readonly', store =>
        idbRequest(store.get(deviceId) as IDBRequest<{ deviceId: string; iv: string; ciphertext: string; snapshotVersion?: number } | undefined>));
      return record ? { iv: record.iv, ciphertext: record.ciphertext, snapshotVersion: record.snapshotVersion ?? 0 } : undefined;
    },
    async putSnapshot(deviceId, snapshot) {
      await withStore(SNAPSHOTS_STORE, 'readwrite', async store => {
        await idbRequest(store.put({ deviceId, iv: snapshot.iv, ciphertext: snapshot.ciphertext, snapshotVersion: snapshot.snapshotVersion }));
      });
    },
    async deleteSnapshot(deviceId) {
      await withStore(SNAPSHOTS_STORE, 'readwrite', async store => {
        await idbRequest(store.delete(deviceId));
      });
    },
  };
}

export function createBrowserLocalSessionStore(): LocalSessionStore {
  if (typeof globalThis.indexedDB === 'undefined') throw new UnsupportedLocalSessionStorageError();
  assertSubtle();
  try {
    void globalThis.navigator?.storage?.persist?.().catch(() => undefined);
  } catch { /* Persistence is best effort; eviction remains an accepted loss path. */ }
  return createLocalSessionStore(createIndexedDbLocalSessionStorageAdapter());
}

