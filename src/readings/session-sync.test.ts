import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conflictMessage,
  draftAckAccepted,
  finalizeAckAccepted,
  httpSyncError,
  isRevokedStatus,
  mayDeleteLocalAfterFinalize,
  REVOKED_SIGN_IN_MESSAGE,
  serverSessionOf,
  syncCompleteAckAccepted,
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

test('server session parsing prefers the nested session object', () => {
  const nested = { session: { id: 'a', hourSlot: 'h' }, id: 'b' };
  assert.equal(serverSessionOf(nested)?.id, 'a');
  const flat = { id: 'b', sessionId: 'b', hourSlotUtc: 'h' };
  assert.equal(serverSessionOf(flat)?.id, 'b');
  assert.equal(serverSessionOf({}), undefined);
});
