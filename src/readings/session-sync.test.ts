import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conflictMessage,
  createLatestOnlySyncRunner,
  deadlineFromHourSlot,
  draftAckAccepted,
  entryAllowed,
  fetchWithTimeout,
  finalizeAckAccepted,
  httpSyncError,
  isEntryClosedAtDeadline,
  isRevokedStatus,
  isSyncConflictCode,
  isSyncTimeoutError,
  mayDeleteLocalAfterFinalize,
  reconnectFinalizationAction,
  REVOKED_SIGN_IN_MESSAGE,
  serverFinalized,
  serverSessionOf,
  SYNC_DEBOUNCE_MS,
  SYNC_FETCH_TIMEOUT_MS,
  SYNC_HEARTBEAT_MS,
  SyncTimeoutError,
  syncCompleteAckAccepted,
  syncDue,
  withTimeout,
  type FetchLike,
} from './session-sync.js';

test('draft ack requires the frozen draft acknowledgement', () => {
  assert.equal(draftAckAccepted({ ack: 'draft', draftAck: true }), true);
  assert.equal(draftAckAccepted({ draftAck: true }), true);
  assert.equal(draftAckAccepted({ ack: 'finalize', finalizationAck: true }), false);
  assert.equal(draftAckAccepted({}), false);
});

test('finalize-only ack does not permit local deletion under the #76 contract', () => {
  // #76 finalize leaves sync pending: finalizationAck true, syncCompleteAck false.
  const finalizeOnly = { ack: 'finalize', finalizationAck: true, syncCompleteAck: false };
  assert.equal(finalizeAckAccepted(finalizeOnly), true);
  assert.equal(syncCompleteAckAccepted(finalizeOnly), false);
  assert.equal(mayDeleteLocalAfterFinalize(finalizeOnly), false);
});

test('local deletion requires finalize ack plus sync-complete ack', () => {
  assert.equal(mayDeleteLocalAfterFinalize({ ack: 'finalize', finalizationAck: true, syncCompleteAck: true }), true);
  assert.equal(mayDeleteLocalAfterFinalize({ ack: 'sync-complete', finalizationAck: true, syncCompleteAck: true }), true);
  assert.equal(mayDeleteLocalAfterFinalize({ ack: 'draft', draftAck: true, syncCompleteAck: true }), false);
  assert.equal(mayDeleteLocalAfterFinalize({}), false);
});

test('sync-complete ack requires the frozen sync-complete acknowledgement', () => {
  assert.equal(syncCompleteAckAccepted({ ack: 'sync-complete', syncCompleteAck: true }), true);
  assert.equal(syncCompleteAckAccepted({ syncCompleteAck: true }), true);
  assert.equal(syncCompleteAckAccepted({ ack: 'draft', draftAck: true, syncCompleteAck: false }), false);
});

test('conflict codes map to recorder-facing messages', () => {
  assert.match(conflictMessage('slot-finalized', 'fallback'), /already been finalized/);
  assert.match(conflictMessage('slot-in-progress', 'fallback'), /another device/);
  assert.match(conflictMessage('slot-in-progress', 'fallback'), /cannot be recovered here/);
  assert.match(conflictMessage('stale-snapshot', 'fallback'), /newer copy/);
  assert.match(conflictMessage('snapshot-version-conflict', 'fallback'), /stay saved on this phone/);
  assert.match(conflictMessage('session-complete', 'fallback'), /fully uploaded/);
  assert.equal(conflictMessage(undefined, 'fallback text'), 'fallback text');
  assert.equal(conflictMessage('unknown-code', 'fallback text'), 'fallback text');
});

test('a revoked recorder sign-in (401) surfaces the take-over message', () => {
  assert.equal(isRevokedStatus(401), true);
  assert.equal(isRevokedStatus(403), false);
  assert.equal(isRevokedStatus(409), false);
  const revoked = httpSyncError(401, 'Your sign-in has expired or is invalid', 'fallback');
  assert.equal(revoked.message, REVOKED_SIGN_IN_MESSAGE);
  assert.equal(revoked.status, 401);
  const conflict = httpSyncError(409, 'This snapshot is older', 'fallback');
  assert.equal(conflict.message, 'This snapshot is older');
  assert.equal(conflict.status, 409);
});

test('a draft ack alone never permits local deletion (#21)', () => {
  // Server-shaped draft ack (spec Sections 4.2 and 10): accepted as a draft
  // sync, but neither finalize nor sync-complete is confirmed.
  const draftOnly = {
    ack: 'draft', draftAck: true, finalizationAck: false, syncCompleteAck: false,
    recordingStatus: 'draft', syncStatus: 'pending',
  };
  assert.equal(draftAckAccepted(draftOnly), true);
  assert.equal(finalizeAckAccepted(draftOnly), false);
  assert.equal(syncCompleteAckAccepted(draftOnly), false);
  assert.equal(mayDeleteLocalAfterFinalize(draftOnly), false);
});

test('Finish while sync is still pending never permits local deletion (#21)', () => {
  // Server-shaped #76 finalize ack: finalization confirmed, sync pending.
  // The encrypted local copy must stay until sync-complete is confirmed.
  const finalizePending = {
    ack: 'finalize', finalizationAck: true, syncCompleteAck: false,
    recordingStatus: 'finalized', syncStatus: 'pending', finalizationReason: 'finish',
  };
  assert.equal(finalizeAckAccepted(finalizePending), true);
  assert.equal(syncCompleteAckAccepted(finalizePending), false);
  assert.equal(mayDeleteLocalAfterFinalize(finalizePending), false);
});

test('only the sync-complete confirmation together with finalize permits deletion (#21)', () => {
  const complete = {
    ack: 'sync-complete', finalizationAck: true, syncCompleteAck: true,
    recordingStatus: 'finalized', syncStatus: 'complete',
  };
  assert.equal(syncCompleteAckAccepted(complete), true);
  assert.equal(mayDeleteLocalAfterFinalize(complete), true);
  // Sync-complete shape without the finalize confirmation still keeps data.
  assert.equal(mayDeleteLocalAfterFinalize({ ack: 'sync-complete', syncCompleteAck: true }), false);
});

test('deadline is hour-slot start plus two hours in UTC (#22)', () => {
  // Spec example: a 3pm slot closes at 5pm, even when started at 3:45pm.
  assert.equal(deadlineFromHourSlot('2026-12-07T15:00:00.000Z'), '2026-12-07T17:00:00.000Z');
  assert.equal(deadlineFromHourSlot('2026-12-07T00:00:00.000Z'), '2026-12-07T02:00:00.000Z');
  // Day rollover stays exact UTC arithmetic, not local or creation time.
  assert.equal(deadlineFromHourSlot('2026-12-07T23:00:00.000Z'), '2026-12-08T01:00:00.000Z');
  assert.equal(deadlineFromHourSlot('not-a-date'), null);
  assert.equal(deadlineFromHourSlot(''), null);
});

test('entry closes exactly at the deadline and stays closed after it (#22)', () => {
  const deadline = '2026-12-07T14:00:00.000Z';
  const deadlineMs = Date.parse(deadline);
  assert.equal(isEntryClosedAtDeadline(deadline, deadlineMs - 1), false);
  assert.equal(isEntryClosedAtDeadline(deadline, deadlineMs), true);
  assert.equal(isEntryClosedAtDeadline(deadline, deadlineMs + 1), true);
  assert.equal(isEntryClosedAtDeadline(deadline, deadlineMs + 86_400_000), true);
  assert.equal(isEntryClosedAtDeadline(undefined, deadlineMs + 1), false);
  assert.equal(isEntryClosedAtDeadline('not-a-date', deadlineMs + 1), false);
});

test('entryAllowed combines the deadline with learned finalization (#22)', () => {
  const before = Date.parse('2026-12-07T13:59:59.999Z');
  const at = Date.parse('2026-12-07T14:00:00.000Z');
  const base = { deadline: '2026-12-07T14:00:00.000Z', recordingStatus: 'draft', finishRequested: false };
  assert.equal(entryAllowed({ ...base, nowMs: before }), true);
  assert.equal(entryAllowed({ ...base, nowMs: at }), false);
  assert.equal(entryAllowed({ ...base, nowMs: at + 1000 }), false);
  // Finished on this phone closes entry even before the deadline.
  assert.equal(entryAllowed({ ...base, nowMs: before, finishRequested: true }), false);
  // Learning server finalization on reconnect closes entry even before
  // the local device clock reaches the deadline (device clock cannot
  // reopen a finalized recording window).
  assert.equal(entryAllowed({ ...base, nowMs: before, recordingStatus: 'finalized' }), false);
  // The deadline can be derived from the server hour slot alone.
  assert.equal(entryAllowed({ nowMs: before, hourSlotUtc: '2026-12-07T12:00:00.000Z', recordingStatus: 'draft' }), true);
  assert.equal(entryAllowed({ nowMs: at, hourSlotUtc: '2026-12-07T12:00:00.000Z', recordingStatus: 'draft' }), false);
  assert.equal(serverFinalized({ recordingStatus: 'finalized' }), true);
  assert.equal(serverFinalized({ recordingStatus: 'draft' }), false);
  assert.equal(serverFinalized(undefined), false);
});

test('reconnect learning of finalization never conflates finalized with sync-complete (#22)', () => {
  // Finalized with sync pending: close entry and upload in-window
  // readings; the local copy must be retained until sync-complete.
  assert.equal(
    reconnectFinalizationAction({ recordingStatus: 'finalized', syncStatus: 'pending' }),
    'close-and-upload',
  );
  // Finalized and fully synchronized: both confirmations present, the
  // local copy may be cleared.
  assert.equal(
    reconnectFinalizationAction({ recordingStatus: 'finalized', syncStatus: 'complete' }),
    'clear-local',
  );
  // A draft is never cleared and never closed by reconnect state alone,
  // whatever its sync status; unknown state changes nothing.
  assert.equal(reconnectFinalizationAction({ recordingStatus: 'draft', syncStatus: 'pending' }), null);
  assert.equal(reconnectFinalizationAction({ recordingStatus: 'draft', syncStatus: 'complete' }), null);
  assert.equal(reconnectFinalizationAction(undefined), null);
  assert.equal(reconnectFinalizationAction(null), null);
  assert.equal(reconnectFinalizationAction({}), null);
});

test('stale/conflict codes pause sync for that version; other errors still retry (#67)', () => {
  assert.equal(isSyncConflictCode('stale-snapshot'), true);
  assert.equal(isSyncConflictCode('snapshot-version-conflict'), true);
  assert.equal(isSyncConflictCode('session-complete'), true);
  assert.equal(isSyncConflictCode('slot-finalized'), false);
  assert.equal(isSyncConflictCode('not-finalized'), false);
  assert.equal(isSyncConflictCode(undefined), false);
  assert.equal(isSyncConflictCode(''), false);
  // The conflict code rides on the thrown sync error for the caller.
  const conflict = httpSyncError(409, 'older', 'fallback', 'stale-snapshot');
  assert.equal(conflict.code, 'stale-snapshot');
  assert.equal(conflict.status, 409);
  const plain = httpSyncError(503, undefined, 'fallback');
  assert.equal(plain.code, undefined);
  assert.equal(plain.message, 'fallback');
});

test('offline sync schedule: ~2s debounce on save, 60s heartbeat, reconnect only with queued work (#21)', () => {
  assert.equal(SYNC_DEBOUNCE_MS, 2_000);
  assert.equal(SYNC_HEARTBEAT_MS, 60_000);
  // A local commit always schedules a sync (work is pending by construction).
  assert.equal(syncDue('save', true), true);
  assert.equal(syncDue('save', false), true);
  // Heartbeat and reconnect retry only an unsynchronized encrypted queue.
  assert.equal(syncDue('heartbeat', true), true);
  assert.equal(syncDue('heartbeat', false), false);
  assert.equal(syncDue('reconnect', true), true);
  assert.equal(syncDue('reconnect', false), false);
});

test('server session parsing prefers the nested session object', () => {
  const nested = { session: { id: 'a', hourSlot: 'h' }, id: 'b' };
  assert.equal(serverSessionOf(nested)?.id, 'a');
  const flat = { id: 'b', sessionId: 'b', hourSlotUtc: 'h' };
  assert.equal(serverSessionOf(flat)?.id, 'b');
  assert.equal(serverSessionOf({}), undefined);
});

test('every recorder sync fetch is bounded by a timeout well under the heartbeat (#165)', () => {
  assert.equal(SYNC_FETCH_TIMEOUT_MS, 15_000);
  assert.ok(SYNC_FETCH_TIMEOUT_MS > 0 && SYNC_FETCH_TIMEOUT_MS < SYNC_HEARTBEAT_MS);
  const timeout = new SyncTimeoutError(SYNC_FETCH_TIMEOUT_MS);
  assert.match(timeout.message, /timed out after 15 seconds/);
  assert.match(timeout.message, /stay saved on this phone/);
  assert.equal(timeout.code, 'sync-timeout');
  assert.equal(isSyncTimeoutError(timeout), true);
  assert.equal(isSyncTimeoutError({ code: 'sync-timeout' }), true);
  assert.equal(isSyncTimeoutError(new Error('boom')), false);
  assert.equal(isSyncConflictCode(timeout.code), false);
});

function fakeResponse(body: object): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

test('fetchWithTimeout passes an abort signal and resolves a prompt fetch (#165)', async () => {
  let seenSignal: AbortSignal | undefined;
  const fetchImpl: FetchLike = async (_input, init) => {
    seenSignal = init?.signal ?? undefined;
    return fakeResponse({ ack: 'draft' });
  };
  const response = await fetchWithTimeout(fetchImpl, '/draft', { method: 'PUT' }, 1_000);
  assert.equal(response.ok, true);
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
});

test('fetchWithTimeout aborts a hung fetch at its timeout and rejects as a sync timeout (#165)', async () => {
  let seenSignal: AbortSignal | undefined;
  let abortObserved = false;
  const hungFetch: FetchLike = (_input, init) => new Promise<Response>((_resolve, reject) => {
    seenSignal = init?.signal ?? undefined;
    seenSignal?.addEventListener('abort', () => {
      abortObserved = true;
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
    // Otherwise never settles: the black-holed connection from #165.
  });
  await assert.rejects(
    fetchWithTimeout(hungFetch, '/draft', { method: 'PUT' }, 25),
    (error: unknown) => {
      assert.equal(isSyncTimeoutError(error), true);
      assert.match(error instanceof Error ? error.message : '', /timed out/);
      return true;
    },
  );
  assert.equal(abortObserved, true);
  assert.equal(seenSignal?.aborted, true);
});

test('fetchWithTimeout rejects with a timeout even when fetch ignores the abort signal (#165)', async () => {
  const deafFetch: FetchLike = () => new Promise<Response>(() => undefined);
  await assert.rejects(
    fetchWithTimeout(deafFetch, '/draft', {}, 25),
    (error: unknown) => isSyncTimeoutError(error),
  );
});

test('fetchWithTimeout propagates a prompt fetch failure unchanged (#165)', async () => {
  const failure = new TypeError('Failed to fetch');
  const failingFetch: FetchLike = async () => { throw failure; };
  await assert.rejects(fetchWithTimeout(failingFetch, '/draft', {}, 1_000), (error: unknown) => error === failure);
});

test('withTimeout settles promptly and times out a hung promise (#165)', async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 1_000), 42);
  await assert.rejects(
    withTimeout(new Promise<number>(() => undefined), 25),
    (error: unknown) => isSyncTimeoutError(error),
  );
});

test('latest-only sync runner coalesces concurrent triggers and uploads the latest state (#165)', async () => {
  let releaseFirstRun: () => void = () => undefined;
  const firstRunGate = new Promise<void>((resolve) => { releaseFirstRun = resolve; });
  const uploadedVersions: number[] = [];
  let latestVersion = 1;
  let runs = 0;
  const runner = createLatestOnlySyncRunner(async () => {
    runs += 1;
    const capturedVersion = latestVersion;
    if (runs === 1) await firstRunGate;
    uploadedVersions.push(capturedVersion);
  }, () => true);

  const drained = runner.trigger();
  assert.equal(runner.isRunning(), true);
  // Rapid commits land while the first upload is in flight.
  latestVersion = 2;
  const coalesced = runner.trigger();
  latestVersion = 3;
  void runner.trigger();
  releaseFirstRun();
  await Promise.all([drained, coalesced]);

  // The in-flight run captured v1; exactly one follow-up run uploaded the
  // latest v3 — v2 was superseded and never uploaded on its own.
  assert.deepEqual(uploadedVersions, [1, 3]);
  assert.equal(runs, 2);
  assert.equal(runner.isRunning(), false);
});

test('latest-only sync runner does not rerun when no work remains after a coalesced trigger (#165)', async () => {
  let runs = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runner = createLatestOnlySyncRunner(async () => {
    runs += 1;
    await gate;
  }, () => false);
  const drained = runner.trigger();
  void runner.trigger();
  release();
  await drained;
  assert.equal(runs, 1);
  // A fresh trigger while idle still runs once (callers gate heartbeat and
  // reconnect with syncDue before triggering).
  await runner.trigger();
  assert.equal(runs, 2);
});
