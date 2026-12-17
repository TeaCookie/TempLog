import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serializePinnedManagerKeys } from './admin-key-crypto';
import {
  FINGERPRINT_SAVE_FAILED_MESSAGE,
  FINGERPRINT_SET_MISMATCH_MESSAGE,
  FINGERPRINT_VERIFIED_MESSAGE,
  MANAGER_KEYS_NOT_LOADED_MESSAGE,
  WAITING_FOR_SIGN_IN_MESSAGE,
  directoryManagersMatchDownloaded,
  enteredRootMatches,
  evaluateFingerprintVerification,
  fingerprintEntryReachable,
  fingerprintVerificationOutcome,
  planManagerKeyLoad,
  trustStateForDownloadedKeys,
} from './key-trust-state';

const DEAD_END_MESSAGE = 'Sign-in is required to verify the manager key.';

test('missing API token after SMS MFA waits for sign-in instead of dead-ending', () => {
  // The reported #121 flow: SMS 2FA completed but getApiToken() has no
  // token yet when the key-trust hook first probes. That must plan a
  // recoverable wait, never the old error with no entry field.
  assert.deepEqual(planManagerKeyLoad(null), { action: 'wait-for-token' });
  assert.deepEqual(planManagerKeyLoad('token'), { action: 'fetch' });
  assert.notEqual(WAITING_FOR_SIGN_IN_MESSAGE, DEAD_END_MESSAGE);
  assert.equal(WAITING_FOR_SIGN_IN_MESSAGE.includes(DEAD_END_MESSAGE), false);
  assert.match(WAITING_FOR_SIGN_IN_MESSAGE, /sign-in/i);
});

test('fingerprint entry stays reachable in loading and error states', () => {
  for (const status of ['loading', 'unverified', 'changed', 'error'] as const) {
    assert.equal(fingerprintEntryReachable(status), true, status);
  }
  assert.equal(fingerprintEntryReachable('trusted'), false);
});

test('downloaded keys trust only against the complete pinned set', () => {
  const owner = { managerIdentityId: 'manager-owner', keyId: 'A'.repeat(64) };
  const second = { managerIdentityId: 'manager-second', keyId: 'B'.repeat(64) };
  const pinned = serializePinnedManagerKeys([owner, second]);

  assert.equal(trustStateForDownloadedKeys([owner, second], pinned, null).status, 'trusted');
  // Added, removed, or rotated managers must re-verify, never auto-trust.
  assert.equal(trustStateForDownloadedKeys([owner], pinned, null).status, 'changed');
  assert.equal(
    trustStateForDownloadedKeys([owner, { managerIdentityId: 'manager-second', keyId: 'C'.repeat(64) }], pinned, null).status,
    'changed',
  );
  // First use on this device (new or legacy account) requires entry.
  assert.equal(trustStateForDownloadedKeys([owner, second], null, null).status, 'unverified');
  const legacy = trustStateForDownloadedKeys([owner, second], null, 'legacy-pin');
  assert.equal(legacy.status, 'unverified');
  assert.match(legacy.message, /single manager key previously/);
});

test('verification before keys load is actionable and never pins a partial set', () => {
  const owner = 'A'.repeat(64);
  const second = 'B'.repeat(64);

  const notLoaded = evaluateFingerprintVerification([owner, second], []);
  assert.deepEqual(notLoaded, { accepted: false, message: MANAGER_KEYS_NOT_LOADED_MESSAGE });
  assert.equal(MANAGER_KEYS_NOT_LOADED_MESSAGE.includes(DEAD_END_MESSAGE), false);

  // Missing one manager or substituting a key never verifies (#69 full-set rule).
  assert.deepEqual(evaluateFingerprintVerification([owner], [owner, second]), {
    accepted: false,
    message: FINGERPRINT_SET_MISMATCH_MESSAGE,
  });
  assert.equal(evaluateFingerprintVerification([owner, 'C'.repeat(64)], [owner, second]).accepted, false);
  assert.equal(evaluateFingerprintVerification([], [owner]).accepted, false);

  // The complete current set, in any order, verifies.
  assert.deepEqual(evaluateFingerprintVerification([second, owner], [owner, second]), { accepted: true });
  assert.deepEqual(evaluateFingerprintVerification([owner], [owner]), { accepted: true });
});

test('a successful verification transitions to trusted only when the pin persisted (#135)', () => {
  const owner = 'A'.repeat(64);
  const second = 'B'.repeat(64);

  assert.deepEqual(fingerprintVerificationOutcome([owner, second], [owner, second], true), {
    status: 'trusted',
    message: FINGERPRINT_VERIFIED_MESSAGE,
  });
  // Matched but not saved: stays actionable, never claims trust.
  assert.deepEqual(fingerprintVerificationOutcome([owner, second], [owner, second], false), {
    status: 'unverified',
    message: FINGERPRINT_SAVE_FAILED_MESSAGE,
  });
  // Mismatch and not-loaded never trust, persisted or not.
  assert.equal(fingerprintVerificationOutcome([owner], [owner, second], true).status, 'unverified');
  assert.equal(fingerprintVerificationOutcome([owner], [], true).status, 'unverified');
});

test('owner-root entry accepts exactly the signing fingerprint, nothing else (#138)', () => {
  const root = 'C'.repeat(64);
  assert.equal(enteredRootMatches([root], root), true);
  assert.equal(enteredRootMatches([root.toLowerCase()], root), true);
  assert.equal(enteredRootMatches([root, root], root), false);
  assert.equal(enteredRootMatches(['D'.repeat(64)], root), false);
  assert.equal(enteredRootMatches([], root), false);
});

test('signed directory managers must equal the downloaded key set (#138)', () => {
  const downloaded = [
    { managerIdentityId: 'mgr-a', keyId: 'A'.repeat(64) },
    { managerIdentityId: 'mgr-b', keyId: 'B'.repeat(64) },
  ];
  assert.equal(directoryManagersMatchDownloaded([
    { managerIdentityId: 'mgr-b', keyId: 'b'.repeat(64) },
    { managerIdentityId: 'mgr-a', keyId: 'A'.repeat(64) },
  ], downloaded), true);
  // Substituted fingerprint, missing manager, and extra manager all fail.
  assert.equal(directoryManagersMatchDownloaded([
    { managerIdentityId: 'mgr-a', keyId: 'F'.repeat(64) },
    { managerIdentityId: 'mgr-b', keyId: 'B'.repeat(64) },
  ], downloaded), false);
  assert.equal(directoryManagersMatchDownloaded([downloaded[0]], downloaded), false);
  assert.equal(directoryManagersMatchDownloaded([], downloaded), false);
});

test('first verification on a surface explains per-install pinning (#135)', () => {
  const owner = { managerIdentityId: 'manager-owner', keyId: 'A'.repeat(64) };
  const trust = trustStateForDownloadedKeys([owner], null, null);
  assert.equal(trust.status, 'unverified');
  assert.match(trust.message, /first verification on this browser or app install/);
  assert.match(trust.message, /does not carry over/);
});
