import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entryBlockMessage, needsSync, recorderPhase, recorderTitle } from './recorder-session-state.js';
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

test('entryBlockMessage gates finished and past-deadline sessions only', () => {
  const beforeDeadline = Date.parse('2026-12-07T13:00:00.000Z');
  assert.equal(entryBlockMessage(sampleState(), beforeDeadline), null);
  assert.match(entryBlockMessage(sampleState({ finishRequested: true }), beforeDeadline) ?? '', /finished on this phone/);
  const atDeadline = Date.parse('2026-12-07T14:00:00.000Z');
  assert.match(entryBlockMessage(sampleState(), atDeadline) ?? '', /two-hour deadline/);
  assert.match(entryBlockMessage(sampleState(), atDeadline + 1000) ?? '', /two-hour deadline/);
});
