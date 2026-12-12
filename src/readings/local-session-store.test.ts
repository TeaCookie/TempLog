import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBrowserLocalSessionStore,
  createLocalSessionStore,
  UnsupportedLocalSessionStorageError,
  type LocalSessionState,
  type LocalSessionStorageAdapter,
  type StoredLocalSnapshot,
} from './local-session-store.js';

function memoryAdapter() {
  const keys = new Map<string, CryptoKey>();
  const snapshots = new Map<string, StoredLocalSnapshot>();
  const adapter: LocalSessionStorageAdapter = {
    async getDeviceKey(deviceId) { return keys.get(deviceId); },
    async putDeviceKey(deviceId, key) { keys.set(deviceId, key); },
    async getSnapshot(deviceId) { return snapshots.get(deviceId); },
    async putSnapshot(deviceId, snapshot) { snapshots.set(deviceId, snapshot); },
    async deleteSnapshot(deviceId) { snapshots.delete(deviceId); },
  };
  return { adapter, keys, snapshots };
}

const deviceId = '123e4567-e89b-42d3-a456-426614174000';
function sampleState(): LocalSessionState {
  const cells: LocalSessionState['cells'] = Array.from({ length: 50 }, () => ({}));
  cells[0] = {
    temp: {
      state: 'value', value: -15.4,
      history: [{ state: 'value', value: -16.4, recordedAt: '2026-12-07T12:00:00.000Z' }, { state: 'value', value: -15.4, recordedAt: '2026-12-07T12:01:00.000Z' }],
    },
    product: { state: 'empty', history: [{ state: 'empty', recordedAt: '2026-12-07T12:00:00.000Z' }] },
  };
  return {
    version: 1, sessionId: '123e4567-e89b-42d3-a456-426614174001', deviceId,
    hourSlot: '2026-12-07T12:00:00.000Z', deadline: '2026-12-07T14:00:00.000Z',
    cells, snapshotVersion: 2, lastSyncedVersion: 1, finishRequested: false, pendingEnvelope: null, syncedEnvelope: null,
  };
}

test('local session round-trips through encrypted storage without plaintext at rest', async () => {
  const { adapter, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  const state = sampleState();
  await store.save(deviceId, state);
  const stored = JSON.stringify([...snapshots.values()]);
  assert.equal(stored.includes('-15.4'), false);
  assert.equal(stored.includes('15.4'), false);
  assert.equal(stored.includes(state.sessionId), false);
  assert.deepEqual(await store.load(deviceId), state);
});

test('updates overwrite the snapshot and clear removes it', async () => {
  const { adapter } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  const state = sampleState();
  await store.save(deviceId, state);
  const updated = { ...state, snapshotVersion: 3, finishRequested: true };
  await store.save(deviceId, updated);
  assert.deepEqual(await store.load(deviceId), updated);
  await store.clear(deviceId);
  assert.equal(await store.load(deviceId), null);
});

test('a snapshot cannot be decrypted with a different device key', async () => {
  const first = memoryAdapter();
  await createLocalSessionStore(first.adapter).save(deviceId, sampleState());
  const second = memoryAdapter();
  second.snapshots.set(deviceId, first.snapshots.get(deviceId)!);
  const otherKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  second.keys.set(deviceId, otherKey);
  await assert.rejects(createLocalSessionStore(second.adapter).load(deviceId));
});

test('a device without a stored key gets no local session', async () => {
  const { adapter, snapshots } = memoryAdapter();
  await createLocalSessionStore(adapter).save(deviceId, sampleState());
  const takeOver = memoryAdapter();
  takeOver.snapshots.set(deviceId, snapshots.get(deviceId)!);
  assert.equal(await createLocalSessionStore(takeOver.adapter).load(deviceId), null);
});

test('the browser store fails closed where IndexedDB is unavailable', () => {
  assert.equal(typeof globalThis.indexedDB, 'undefined');
  assert.throws(() => createBrowserLocalSessionStore(), UnsupportedLocalSessionStorageError);
});
