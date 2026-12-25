import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCoalescingSaver } from './coalescing-saver.js';
import {
  createLatestOnlySyncRunner,
  fetchWithTimeout,
  isSyncTimeoutError,
  type FetchLike,
} from './session-sync.js';

function gate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test('saver persists the first save, then only the latest queued state (#165)', async () => {
  const saved: number[] = [];
  const first = gate();
  const saver = createCoalescingSaver<number>(async (version) => {
    if (version === 1) await first.promise;
    saved.push(version);
  }, (version) => version);

  const firstSave = saver.enqueue(1);
  const secondSave = saver.enqueue(2);
  const thirdSave = saver.enqueue(3);
  assert.equal(saver.isSaving(), true);
  assert.deepEqual(saved, []);

  first.release();
  // Every waiter's state (or a newer superseding state) is durable.
  await Promise.all([firstSave, secondSave, thirdSave]);
  await saver.drain();
  assert.deepEqual(saved, [1, 3]);
  assert.equal(saver.isSaving(), false);
});

test('an older version enqueued after a newer one never displaces the newest pending state (#165)', async () => {
  const saved: number[] = [];
  const first = gate();
  const saver = createCoalescingSaver<number>(async (version) => {
    if (version === 1) await first.promise;
    saved.push(version);
  }, (version) => version);

  const saves = [saver.enqueue(1), saver.enqueue(5), saver.enqueue(3)];
  first.release();
  await Promise.all(saves);
  // The late v3 (e.g. an ack for an older snapshot) persisted after v1 but
  // the newest v5 still landed last, so a reload resumes v5.
  assert.deepEqual(saved, [1, 3, 5]);
  assert.equal(saved[saved.length - 1], 5);
});

test('a failed save rejects its waiters and still persists the newer queued state (#165)', async () => {
  const saved: number[] = [];
  const saver = createCoalescingSaver<number>(async (version) => {
    if (version === 1) throw new Error('disk full');
    saved.push(version);
  }, (version) => version);

  const failed = saver.enqueue(1);
  const rejection = assert.rejects(failed, /disk full/);
  const newer = saver.enqueue(2);
  await rejection;
  await newer;
  assert.deepEqual(saved, [2]);
});

test('drain resolves only once in-flight and queued saves settle, and the saver stays reusable (#165)', async () => {
  const saved: number[] = [];
  const first = gate();
  const saver = createCoalescingSaver<number>(async (version) => {
    if (version === 1) await first.promise;
    saved.push(version);
  }, (version) => version);

  void saver.enqueue(1);
  void saver.enqueue(2);
  let drained = false;
  const draining = saver.drain().then(() => { drained = true; });
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  assert.equal(drained, false);

  first.release();
  await draining;
  assert.equal(drained, true);
  assert.deepEqual(saved, [1, 2]);

  await saver.enqueue(3);
  assert.deepEqual(saved, [1, 2, 3]);
});

test('a wipe-ordered item runs after queued saves and nothing resurrects after it (#165)', async () => {
  type Item = { kind: 'save'; version: number } | { kind: 'clear' };
  const ops: string[] = [];
  const first = gate();
  const saver = createCoalescingSaver<Item>(async (item) => {
    if (item.kind === 'save' && item.version === 1) await first.promise;
    ops.push(item.kind === 'save' ? `save:${item.version}` : 'clear');
  }, (item) => (item.kind === 'clear' ? Number.POSITIVE_INFINITY : item.version));

  const saves = [saver.enqueue({ kind: 'save', version: 1 }), saver.enqueue({ kind: 'save', version: 2 })];
  const wipe = saver.enqueue({ kind: 'clear' });
  first.release();
  await Promise.all([...saves, wipe]);
  await saver.drain();
  assert.equal(ops[ops.length - 1], 'clear');
  assert.equal(ops.filter((op) => op === 'clear').length, 1);
});

test('commits paint and persist while a sync fetch hangs; recovery uploads only the latest version (#165)', async () => {
  type State = { snapshotVersion: number; value: number; lastSyncedVersion: number };
  let painted: State = { snapshotVersion: 0, value: 0, lastSyncedVersion: 0 };
  const persisted = new Map<number, State>();
  const saver = createCoalescingSaver<State>(async (state) => {
    persisted.set(state.snapshotVersion, state);
  }, (state) => state.snapshotVersion);

  const attempted: number[] = [];
  const uploaded: number[] = [];
  let hangFirstAttempt = true;
  const fakeFetch: FetchLike = (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshotVersion: number };
    attempted.push(body.snapshotVersion);
    if (hangFirstAttempt) {
      hangFirstAttempt = false;
      // Black-holed connection: never settles until the abort fires.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    }
    uploaded.push(body.snapshotVersion);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ ack: 'draft', draftAck: true }),
    } as Response);
  };

  let status = '';
  const runner = createLatestOnlySyncRunner(async () => {
    const state = painted;
    if (state.snapshotVersion === state.lastSyncedVersion) return;
    try {
      const response = await fetchWithTimeout(fakeFetch, '/draft', {
        method: 'PUT',
        body: JSON.stringify({ snapshotVersion: state.snapshotVersion }),
      }, 30);
      const result = await response.json() as { ack?: string };
      assert.equal(result.ack, 'draft');
      if (painted.snapshotVersion === state.snapshotVersion) {
        painted = { ...painted, lastSyncedVersion: state.snapshotVersion };
        await saver.enqueue(painted);
      }
    } catch (error) {
      // A timeout/failed sync keeps readings local; nothing is deleted.
      status = error instanceof Error ? error.message : 'sync failed';
      assert.equal(isSyncTimeoutError(error) || attempted.length > 0, true);
    }
  }, () => painted.snapshotVersion !== painted.lastSyncedVersion);

  // Mirrors use-recorder-session commitCells after #165: paint synchronously
  // from in-memory state, persist on the saver path, trigger sync separately.
  function commit(value: number): boolean {
    painted = { ...painted, snapshotVersion: painted.snapshotVersion + 1, value };
    void saver.enqueue(painted).catch(() => { status = 'could not save this reading on this phone'; });
    void runner.trigger();
    return true;
  }

  assert.equal(commit(1), true);
  // The v1 upload is now hung on the dead connection. Entry does not wait:
  // each following utterance paints immediately, one per commit.
  assert.equal(commit(2), true);
  assert.equal(painted.snapshotVersion, 2);
  assert.equal(commit(3), true);
  assert.equal(painted.snapshotVersion, 3);
  assert.equal(painted.value, 3);

  await saver.drain();
  assert.equal(persisted.get(3)?.value, 3);

  // The hung attempt aborts at its timeout; the follow-up run uploads only
  // the latest version (complete replacement), never superseded v1/v2.
  await runner.trigger();
  assert.deepEqual(attempted, [1, 3]);
  assert.deepEqual(uploaded, [3]);
  assert.match(status, /timed out/);
  assert.equal(painted.lastSyncedVersion, 3);

  // Reload on the same device resumes the latest persisted cells/version.
  const reloaded = persisted.get(3);
  assert.equal(reloaded?.snapshotVersion, 3);
  assert.equal(reloaded?.value, 3);
});
