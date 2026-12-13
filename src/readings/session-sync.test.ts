import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conflictMessage,
  draftAckAccepted,
  finalizeAckAccepted,
  httpSyncError,
  isRevokedStatus,
  isSyncConflictCode,
  mayDeleteLocalAfterFinalize,
  REVOKED_SIGN_IN_MESSAGE,
  serverSessionOf,
  SYNC_DEBOUNCE_MS,
  SYNC_HEARTBEAT_MS,
  syncCompleteAckAccepted,
  syncDue,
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
