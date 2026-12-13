import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitDecision, entryBlockMessage, needsSync, recorderPhase, recorderTitle, reconcileLoadedSession } from './recorder-session-state.js';
import type { LocalSessionState } from './local-session-store.js';

function sampleState(overrides: Partial<LocalSessionState> = {}): LocalSessionState {
  return {
    version: 1,
    sessionId: '123e4567-e89b-42d3-a456-426614174001',
    deviceId: '123e4567-e89b-42d3-a456-426614174000',
    hourSlot: '2026-12-07T12:00:00.000Z',
    deadline: '2026-12-07T14:00:00.000Z',
    cells: Array.from({ length: 50 }, () => ({})),
    snapshotVersion: 2,
    lastSyncedVersion: 2,
    finishRequested: false,
    pendingEnvelope: null,
    syncedEnvelope: null,
    ...overrides,
  };
}

const envelope = { version: 1 as const, wrappedKey: 'W', iv: 'I', ciphertext: 'C' };

test('needsSync is false only for a fully synced draft with nothing pending', () => {
  assert.equal(needsSync(null), false);
  assert.equal(needsSync(undefined), false);
  assert.equal(needsSync(sampleState()), false);
  assert.equal(needsSync(sampleState({ lastSyncedVersion: 1 })), true);
  assert.equal(needsSync(sampleState({ pendingEnvelope: envelope })), true);
  assert.equal(needsSync(sampleState({ finishRequested: true })), true);
});

test('recorderPhase mirrors the old JSX chain: loading, storage, start, finish-pending, recording', () => {
  assert.equal(recorderPhase({ loaded: false, storageAvailable: false, state: null }), 'loading');
  assert.equal(recorderPhase({ loaded: true, storageAvailable: false, state: null }), 'storage-unsupported');
  assert.equal(recorderPhase({ loaded: true, storageAvailable: false, state: sampleState() }), 'storage-unsupported');
  assert.equal(recorderPhase({ loaded: true, storageAvailable: true, state: null }), 'start');
  assert.equal(recorderPhase({ loaded: true, storageAvailable: true, state: sampleState({ finishRequested: true }) }), 'finish-pending');
  assert.equal(recorderPhase({ loaded: true, storageAvailable: true, state: sampleState() }), 'recording');
});

test('recorderTitle prefers finish-queued, then resume, then record', () => {
  assert.equal(recorderTitle({ finishRequested: true, resumedAtLoad: true, state: sampleState() }), 'Finish queued');
  assert.equal(recorderTitle({ finishRequested: false, resumedAtLoad: true, state: sampleState() }), 'Resume session');
  assert.equal(recorderTitle({ finishRequested: false, resumedAtLoad: true, state: null }), 'Record a session');
  assert.equal(recorderTitle({ finishRequested: false, resumedAtLoad: false, state: sampleState() }), 'Record a session');
  assert.equal(recorderTitle({ finishRequested: false, resumedAtLoad: false, state: null }), 'Record a session');
});

test('needsSync pauses for a server-rejected (blocked) version until a new commit (#67)', () => {
  assert.equal(needsSync(sampleState({ snapshotVersion: 3, lastSyncedVersion: 2, syncBlockedVersion: 3 })), false);
  assert.equal(needsSync(sampleState({ snapshotVersion: 3, lastSyncedVersion: 2, syncBlockedVersion: 3, finishRequested: true })), false);
  // A new commit bumps past the blocked version and sync resumes.
  assert.equal(needsSync(sampleState({ snapshotVersion: 4, lastSyncedVersion: 2, syncBlockedVersion: 3 })), true);
  // A blocked version that later matches the synced version needs nothing.
  assert.equal(needsSync(sampleState({ snapshotVersion: 3, lastSyncedVersion: 3, syncBlockedVersion: 3 })), false);
  assert.equal(needsSync(sampleState({ snapshotVersion: 2, lastSyncedVersion: 1, syncBlockedVersion: 1 })), true);
});

test('reconcileLoadedSession: reload after Finish keeps the server outcome (#67)', () => {
  // Finalized + fully synchronized on the server: wipe locally, no history.
  assert.deepEqual(
    reconcileLoadedSession({ recordingStatus: 'finalized', syncStatus: 'complete' }),
    { action: 'clear-local', status: 'Session finished and uploaded.' },
  );
  // Finalized on the server but sync still pending: Finish remains in
  // effect after reload and the local in-window readings upload.
  const queued = reconcileLoadedSession({ recordingStatus: 'finalized', syncStatus: 'pending' });
  assert.equal(queued.action, 'queue-finish');
  assert.match(queued.action === 'queue-finish' ? queued.status : '', /finalized on the server/);
  // Draft on the server: keep recording locally, sync retries normally.
  assert.deepEqual(reconcileLoadedSession({ recordingStatus: 'draft', syncStatus: 'pending' }), { action: 'keep' });
  assert.deepEqual(reconcileLoadedSession(null), { action: 'keep' });
  assert.deepEqual(reconcileLoadedSession(undefined, 503), { action: 'keep' });
});

test('reconcileLoadedSession: revoked sign-in and other-device sessions keep local data (#67)', () => {
  const revoked = reconcileLoadedSession(null, 401);
  assert.equal(revoked.action, 'revoked');
  assert.match(revoked.action === 'revoked' ? revoked.status : '', /replaced by a sign-in on another device/);
  const otherDevice = reconcileLoadedSession(null, 403);
  assert.equal(otherDevice.action, 'blocked-other-device');
  assert.match(otherDevice.action === 'blocked-other-device' ? otherDevice.status : '', /belongs to another device/);
  assert.match(otherDevice.action === 'blocked-other-device' ? otherDevice.status : '', /cannot be recovered here/);
  // A 401 wins over any session summary the caller might pass alongside.
  assert.equal(reconcileLoadedSession({ recordingStatus: 'finalized', syncStatus: 'complete' }, 401).action, 'revoked');
});

test('commitDecision: a stale tab adopts the persisted state instead of overwriting it (#67)', () => {
  const current = sampleState({ snapshotVersion: 2 });
  // Same version (the normal same-tab path): proceed.
  assert.deepEqual(commitDecision(sampleState({ snapshotVersion: 2 }), current), { action: 'proceed' });
  // Persisted missing entirely (another tab finished, synced, and wiped).
  const wiped = commitDecision(null, current);
  assert.equal(wiped.action, 'adopt-persisted');
  assert.equal(wiped.action === 'adopt-persisted' ? wiped.state : 'x', null);
  // Another tab advanced the snapshot version.
  const advanced = sampleState({ snapshotVersion: 3 });
  const adoptAdvanced = commitDecision(advanced, current);
  assert.equal(adoptAdvanced.action, 'adopt-persisted');
  assert.deepEqual(adoptAdvanced.action === 'adopt-persisted' ? adoptAdvanced.state : null, advanced);
  assert.match(adoptAdvanced.action === 'adopt-persisted' ? adoptAdvanced.status : '', /another tab/);
  // Another tab queued Finish at the same version: entry must stop.
  const queuedFinish = sampleState({ snapshotVersion: 2, finishRequested: true });
  const adoptFinish = commitDecision(queuedFinish, current);
  assert.equal(adoptFinish.action, 'adopt-persisted');
  assert.match(adoptFinish.action === 'adopt-persisted' ? adoptFinish.status : '', /finished on this phone/);
  // A different session was persisted: adopt it rather than resurrecting ours.
  const otherSession = sampleState({ snapshotVersion: 1, sessionId: '123e4567-e89b-42d3-a456-426614174099' });
  const adoptOther = commitDecision(otherSession, current);
  assert.equal(adoptOther.action, 'adopt-persisted');
  assert.deepEqual(adoptOther.action === 'adopt-persisted' ? adoptOther.state : null, otherSession);
  // Persisted behind the in-memory copy (same tab, save already applied
  // in memory): proceed, the commit carries the newer version.
  assert.deepEqual(commitDecision(sampleState({ snapshotVersion: 1 }), current), { action: 'proceed' });
});

test('entryBlockMessage gates finished and past-deadline sessions only', () => {
  const beforeDeadline = Date.parse('2026-12-07T13:00:00.000Z');
  assert.equal(entryBlockMessage(sampleState(), beforeDeadline), null);
  assert.equal(entryBlockMessage(sampleState(), Date.parse('2026-12-07T13:59:59.999Z')), null);
  assert.match(entryBlockMessage(sampleState({ finishRequested: true }), beforeDeadline) ?? '', /finished on this phone/);
  const atDeadline = Date.parse('2026-12-07T14:00:00.000Z');
  assert.match(entryBlockMessage(sampleState(), atDeadline) ?? '', /two-hour deadline/);
  assert.match(entryBlockMessage(sampleState(), atDeadline + 1000) ?? '', /two-hour deadline/);
});
