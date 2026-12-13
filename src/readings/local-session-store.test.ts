import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSnapshotPayload,
  commitLocalCells,
  createBrowserLocalSessionStore,
  createLocalSessionStore,
  filterCellToWindow,
  probeBrowserLocalSessionStorage,
  probeLocalSessionStorage,
  queueLocalFinish,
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

test('stored snapshot carries its version and no plaintext anywhere at rest', async () => {
  const { adapter, keys, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  const state = sampleState();
  await store.save(deviceId, state);
  const stored = snapshots.get(deviceId)!;
  assert.equal(stored.snapshotVersion, state.snapshotVersion);
  assert.deepEqual(Object.keys(stored).sort(), ['ciphertext', 'iv', 'snapshotVersion']);
  // Scan every persisted value (snapshots and key records) for plaintext.
  const atRest = JSON.stringify([...snapshots.values()]) + JSON.stringify([...keys.entries()].map(([id, key]) => ({ id, extractable: key.extractable, usages: key.usages })));
  for (const secret of ['-15.4', '15.4', '-16.4', state.sessionId, state.hourSlot, 'sample']) {
    assert.equal(atRest.includes(secret), false, `plaintext leaked at rest: ${secret}`);
  }
  const key = keys.get(deviceId)!;
  assert.equal(key.extractable, false);
  assert.deepEqual([...key.usages].sort(), ['decrypt', 'encrypt']);
  const algorithm = key.algorithm as unknown as { name: string; length: number };
  assert.equal(algorithm.name, 'AES-GCM');
  assert.equal(algorithm.length, 256);
});

test('saving a newer version overwrites the stored snapshot version', async () => {
  const { adapter, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  await store.save(deviceId, sampleState());
  await store.save(deviceId, { ...sampleState(), snapshotVersion: 7 });
  assert.equal(snapshots.get(deviceId)!.snapshotVersion, 7);
  assert.equal((await store.load(deviceId))!.snapshotVersion, 7);
});

test('storage probe passes with a persistent non-exportable key adapter', async () => {
  const { adapter } = memoryAdapter();
  assert.equal(await probeLocalSessionStorage(adapter, deviceId), true);
  // Second probe reuses the persisted key instead of generating a new one.
  assert.equal(await probeLocalSessionStorage(adapter, deviceId), true);
});

test('storage probe fails closed when the adapter drops device keys', async () => {
  const adapter: LocalSessionStorageAdapter = {
    async getDeviceKey() { return undefined; },
    async putDeviceKey() { /* silently dropped */ },
    async getSnapshot() { return undefined; },
    async putSnapshot() { /* dropped */ },
    async deleteSnapshot() { /* dropped */ },
  };
  assert.equal(await probeLocalSessionStorage(adapter, deviceId), false);
  await assert.rejects(createLocalSessionStore(adapter).save(deviceId, sampleState()), UnsupportedLocalSessionStorageError);
});

test('storage probe fails closed when the stored key is exportable', async () => {
  const keys = new Map<string, CryptoKey>();
  const adapter: LocalSessionStorageAdapter = {
    async getDeviceKey(id) { return keys.get(id); },
    async putDeviceKey(id) {
      keys.set(id, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']));
    },
    async getSnapshot() { return undefined; },
    async putSnapshot() { /* unused */ },
    async deleteSnapshot() { /* unused */ },
  };
  assert.equal(await probeLocalSessionStorage(adapter, deviceId), false);
});

test('browser storage probe reports unsupported outside a browser', async () => {
  assert.equal(await probeBrowserLocalSessionStorage(), false);
});

test('snapshot payload excludes changes recorded at or after the deadline', () => {
  const state = sampleState();
  state.cells[0] = {
    temp: {
      state: 'value', value: -10.0,
      history: [
        { state: 'value', value: -16.4, recordedAt: '2026-12-07T12:00:00.000Z' },
        { state: 'value', value: -15.4, recordedAt: '2026-12-07T13:59:59.000Z' },
        { state: 'value', value: -10.0, recordedAt: '2026-12-07T14:00:00.000Z' },
        { state: 'value', value: -9.0, recordedAt: '2026-12-07T15:00:00.000Z' },
      ],
    },
    product: {
      state: 'empty',
      history: [{ state: 'empty', recordedAt: '2026-12-07T14:30:00.000Z' }],
    },
  };
  const payload = buildSnapshotPayload(state);
  assert.deepEqual(payload.rows[0].temp, {
    state: 'value', value: -15.4,
    history: [
      { state: 'value', value: -16.4, recordedAt: '2026-12-07T12:00:00.000Z' },
      { state: 'value', value: -15.4, recordedAt: '2026-12-07T13:59:59.000Z' },
    ],
  });
  // A cell whose only change is post-deadline becomes not-recorded.
  assert.deepEqual(payload.rows[0].product, { state: 'not-recorded', history: [] });
  assert.deepEqual(payload.rows[1].temp, { state: 'not-recorded', history: [] });
});

test('deadline filtering keeps the in-window empty state and drops bad timestamps', () => {
  const deadline = Date.parse('2026-12-07T14:00:00.000Z');
  assert.deepEqual(filterCellToWindow({
    state: 'value', value: 1,
    history: [
      { state: 'empty', recordedAt: '2026-12-07T12:00:00.000Z' },
      { state: 'value', value: 1, recordedAt: 'not-a-date' },
    ],
  }, deadline), {
    state: 'empty',
    history: [{ state: 'empty', recordedAt: '2026-12-07T12:00:00.000Z' }],
  });
  assert.deepEqual(filterCellToWindow(undefined, deadline), { state: 'not-recorded', history: [] });
});

test('offline recording survives reload on the registered device (#21)', async () => {
  const { adapter, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  // Offline commits after online creation: each bumps the monotonic version
  // and persists locally before any network call would be made.
  const v1 = { ...sampleState(), snapshotVersion: 1, lastSyncedVersion: 0, pendingEnvelope: null, syncedEnvelope: null };
  await store.save(deviceId, v1);
  const cellsV2 = v1.cells.map((row, index) => index === 1
    ? { temp: { state: 'value' as const, value: -20.5, history: [{ state: 'value' as const, value: -20.5, recordedAt: '2026-12-07T12:05:00.000Z' }] } }
    : row);
  const v2 = { ...v1, cells: cellsV2, snapshotVersion: 2 };
  await store.save(deviceId, v2);
  // Durable offline Finish: queued locally with its pending envelope.
  const v3: LocalSessionState = {
    ...v2, snapshotVersion: 3, finishRequested: true,
    pendingEnvelope: { version: 1, wrappedKey: 'W'.repeat(342), iv: 'I'.repeat(16), ciphertext: 'C'.repeat(87_403) },
  };
  await store.save(deviceId, v3);
  assert.equal(snapshots.get(deviceId)!.snapshotVersion, 3);
  // Reload/restart: a fresh store over the same adapter (same device key)
  // resumes the unfinished session decrypting locally, no sign-in needed.
  const reloaded = await createLocalSessionStore(adapter).load(deviceId);
  assert.deepEqual(reloaded, v3);
  assert.equal(reloaded!.finishRequested, true);
  // Nothing plaintext at rest, queued envelope included.
  const atRest = JSON.stringify([...snapshots.values()]);
  for (const secret of ['-15.4', '15.4', '-20.5', '20.5', v3.sessionId, v3.hourSlot]) {
    assert.equal(atRest.includes(secret), false, `plaintext leaked at rest: ${secret}`);
  }
});

test('snapshot payload is a complete replacement with all 50 rows at every fill level (#21)', () => {
  const empty = { ...sampleState(), cells: Array.from({ length: 50 }, () => ({})) };
  const emptyPayload = buildSnapshotPayload(empty);
  assert.equal(emptyPayload.rows.length, 50);
  assert.deepEqual(emptyPayload.rows.map(row => row.number), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.ok(emptyPayload.rows.every(row => row.temp.state === 'not-recorded' && row.product.state === 'not-recorded'));
  assert.equal(emptyPayload.hourSlot, empty.hourSlot);
  assert.equal(emptyPayload.version, 1);

  const oneFilled = buildSnapshotPayload(sampleState());
  assert.equal(oneFilled.rows.length, 50);
  assert.equal(oneFilled.rows[0].temp.state, 'value');
  assert.equal(oneFilled.rows[0].product.state, 'empty');
  assert.ok(oneFilled.rows.slice(1).every(row => row.temp.state === 'not-recorded' && row.product.state === 'not-recorded'));
});

test('a server-blocked snapshot version survives reload in encrypted storage (#67)', async () => {
  const { adapter, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  const blocked: LocalSessionState = { ...sampleState(), snapshotVersion: 3, lastSyncedVersion: 2, syncBlockedVersion: 3 };
  await store.save(deviceId, blocked);
  // Reload on the same device resumes with the block intact, still no
  // plaintext at rest.
  assert.deepEqual(await createLocalSessionStore(adapter).load(deviceId), blocked);
  const atRest = JSON.stringify([...snapshots.values()]);
  assert.equal(atRest.includes('-15.4'), false);
  // A legacy stored state without the field (pre-#67) still decodes.
  const legacy = sampleState();
  await store.save(deviceId, legacy);
  assert.deepEqual(await store.load(deviceId), legacy);
});

const pending = { version: 1 as const, wrappedKey: 'W', iv: 'I', ciphertext: 'C' };

function filledCells(row: number, value: number): LocalSessionState['cells'] {
  const cells: LocalSessionState['cells'] = Array.from({ length: 50 }, () => ({}));
  cells[row] = {
    temp: {
      state: 'value', value,
      history: [{ state: 'value', value, recordedAt: '2026-12-07T12:05:00.000Z' }],
    },
  };
  return cells;
}

test('offline commits bump the monotonic version and clear pending/blocked sync state (#21)', () => {
  // Fully synced at v2, then the signal drops: each local commit queues.
  const synced: LocalSessionState = {
    ...sampleState(), snapshotVersion: 2, lastSyncedVersion: 2,
    pendingEnvelope: pending, syncBlockedVersion: 2,
  };
  const once = commitLocalCells(synced, filledCells(1, -20.5));
  assert.equal(once.snapshotVersion, 3);
  assert.equal(once.lastSyncedVersion, 2);
  assert.equal(once.pendingEnvelope, null);
  assert.equal(once.syncBlockedVersion, undefined);
  assert.equal(once.finishRequested, false);
  assert.equal(once.sessionId, synced.sessionId);
  // Versions keep climbing monotonically while offline; the synced
  // watermark never moves without a server ack.
  const twice = commitLocalCells(once, filledCells(2, -19.5));
  const thrice = commitLocalCells(twice, filledCells(3, -18.5));
  assert.deepEqual([twice.snapshotVersion, thrice.snapshotVersion, thrice.lastSyncedVersion], [4, 5, 2]);
  // Re-applying the same transition yields the same version (retry-safe).
  assert.equal(commitLocalCells(synced, filledCells(1, -20.5)).snapshotVersion, once.snapshotVersion);
});

test('queued Finish seals the session, is idempotent, and keeps the snapshot version (#21)', () => {
  const recording = commitLocalCells(sampleState(), filledCells(0, -15.4));
  const queued = queueLocalFinish(recording);
  assert.equal(queued.finishRequested, true);
  assert.equal(queued.snapshotVersion, recording.snapshotVersion);
  assert.deepEqual(queued.cells, recording.cells);
  // Retrying Finish (e.g. after reload) changes nothing further.
  assert.deepEqual(queueLocalFinish(queued), queued);
  // No further edits are accepted into a sealed session.
  assert.throws(() => commitLocalCells(queued, filledCells(1, -1)), /finished on this phone/);
});

test('offline commit, offline Finish, then reload resumes the sealed encrypted queue (#21)', async () => {
  const { adapter, snapshots } = memoryAdapter();
  const store = createLocalSessionStore(adapter);
  const created: LocalSessionState = {
    ...sampleState(), snapshotVersion: 0, lastSyncedVersion: 0, pendingEnvelope: null, syncedEnvelope: null,
  };
  await store.save(deviceId, created);
  let state = commitLocalCells(created, filledCells(0, -15.4));
  await store.save(deviceId, state);
  state = commitLocalCells(state, filledCells(1, -20.5));
  await store.save(deviceId, state);
  state = queueLocalFinish(state);
  await store.save(deviceId, state);
  assert.equal(snapshots.get(deviceId)!.snapshotVersion, 2);
  // Reload/restart on the registered device: the sealed queue decrypts
  // with the persisted device key, versions and Finish intact. (Compare
  // against the JSON-normalized state: persistence drops undefined keys.)
  const reloaded = await createLocalSessionStore(adapter).load(deviceId);
  assert.deepEqual(reloaded, JSON.parse(JSON.stringify(state)) as LocalSessionState);
  assert.equal(reloaded!.finishRequested, true);
  assert.notEqual(reloaded!.snapshotVersion, reloaded!.lastSyncedVersion);
  // Only the latest complete replacement uploads: 50 rows, latest cells.
  const payload = buildSnapshotPayload(reloaded!);
  assert.equal(payload.rows.length, 50);
  assert.equal(payload.rows[0].temp.state, 'not-recorded');
  assert.deepEqual(payload.rows[1].temp, {
    state: 'value', value: -20.5,
    history: [{ state: 'value', value: -20.5, recordedAt: '2026-12-07T12:05:00.000Z' }],
  });
  for (const secret of ['-20.5', '20.5', '-15.4', reloaded!.sessionId, reloaded!.hourSlot]) {
    assert.equal(JSON.stringify([...snapshots.values()]).includes(secret), false, `plaintext leaked at rest: ${secret}`);
  }
});
