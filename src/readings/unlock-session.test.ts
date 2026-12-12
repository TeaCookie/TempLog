import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ABSOLUTE_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  UnlockSession,
  type LockReason,
} from './unlock-session';
import {
  UNLOCK_BACKOFF_MAX_MS,
  assessPassphrase,
  backoffRemainingMs,
  computeBackoffDelayMs,
  readBackoffState,
  recordFailedUnlock,
  resetUnlockBackoff,
  type BackoffStorage,
} from './unlock-attempts';
import {
  KEY_KDF_ITERATIONS,
  createPassphraseEnvelope,
  createRecoveryEnvelope,
  generateRecoveryKey,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
} from './admin-key-crypto';

const MINUTE_MS = 60 * 1000;

function memoryStorage(): BackoffStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('unlock locks after 15 minutes of inactivity and clears key material', () => {
  assert.equal(IDLE_TIMEOUT_MS, 15 * MINUTE_MS);
  assert.equal(ABSOLUTE_TIMEOUT_MS, 8 * 60 * MINUTE_MS);
  let now = 1_000_000;
  const reasons: LockReason[] = [];
  const session = new UnlockSession({ now: () => now, onLock: (reason) => reasons.push(reason) });
  const keyBytes = new Uint8Array([1, 2, 3, 4]);
  const fakeCryptoKey = { type: 'secret' } as unknown as CryptoKey;
  session.unlock({ privateKeyPem: 'PEM-DATA', cryptoKey: fakeCryptoKey, privateKeyBytes: keyBytes });

  now += 14 * MINUTE_MS + 59_000;
  assert.equal(session.isUnlocked(), true);
  assert.equal(session.getPrivateKeyPem(), 'PEM-DATA');

  now += 1000; // Exactly 15 minutes since unlock (no activity since).
  assert.equal(session.isUnlocked(), false);
  assert.deepEqual(reasons, ['idle']);
  assert.equal(session.getPrivateKeyPem(), null);
  assert.equal(session.getCryptoKey(), null);
  assert.equal(session.hasKeyMaterial(), false);
  assert.deepEqual([...keyBytes], [0, 0, 0, 0], 'mutable key bytes are zeroed on lock');
});

test('activity defers the idle lock but never the 8-hour absolute lock', () => {
  let now = 0;
  const reasons: LockReason[] = [];
  const session = new UnlockSession({ now: () => now, onLock: (reason) => reasons.push(reason) });
  session.unlock({ privateKeyPem: 'PEM' });

  // Stay active every 10 minutes for just under 8 hours.
  for (let minute = 10; minute < 480; minute += 10) {
    now = minute * MINUTE_MS;
    assert.equal(session.recordActivity(), true, `still unlocked at ${minute} minutes`);
  }
  now = 8 * 60 * MINUTE_MS - 1000;
  assert.equal(session.recordActivity(), true);
  now = 8 * 60 * MINUTE_MS; // Absolute boundary, moments after activity.
  assert.equal(session.recordActivity(), false);
  assert.deepEqual(reasons, ['absolute']);
  assert.equal(session.getPrivateKeyPem(), null);
});

test('tab switch and focus loss alone do not lock', () => {
  let now = 0;
  const session = new UnlockSession({ now: () => now });
  session.unlock({ privateKeyPem: 'PEM' });

  now = 5 * MINUTE_MS;
  assert.equal(session.onVisibilityChange(true), true, 'hiding the tab does not lock');
  assert.equal(session.isUnlocked(), true);
  now = 10 * MINUTE_MS;
  assert.equal(session.onVisibilityChange(false), true, 'returning inside the window stays unlocked');
  assert.equal(session.getPrivateKeyPem(), 'PEM');

  // Time itself still counts while hidden: returning after 15 idle minutes
  // locks because the idle limit passed, not because focus was lost.
  now = 20 * MINUTE_MS;
  assert.equal(session.onVisibilityChange(false), false);
  assert.equal(session.getPrivateKeyPem(), null);
});

test('manual lock clears material once and stays locked', () => {
  const reasons: LockReason[] = [];
  const session = new UnlockSession({ onLock: (reason) => reasons.push(reason) });
  session.unlock({ privateKeyPem: 'SECRET-PEM' });
  session.lock();
  session.lock();
  assert.deepEqual(reasons, ['manual']);
  assert.equal(session.isUnlocked(), false);
  assert.equal(session.recordActivity(), false);
  assert.equal(session.hasKeyMaterial(), false);
});

test('backoff grows exponentially, caps, persists, and resets on success', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(computeBackoffDelayMs),
    [0, 1000, 2000, 4000, 8000, 16000, 32000],
  );
  assert.equal(computeBackoffDelayMs(100), UNLOCK_BACKOFF_MAX_MS);

  const storage = memoryStorage();
  const t0 = 50_000;
  const first = recordFailedUnlock(storage, 'identity-1', t0);
  assert.equal(first.failures, 1);
  assert.equal(backoffRemainingMs(first, t0), 1000);
  assert.equal(backoffRemainingMs(readBackoffState(storage, 'identity-1'), t0 + 999), 1);
  assert.equal(backoffRemainingMs(readBackoffState(storage, 'identity-1'), t0 + 1000), 0);

  const second = recordFailedUnlock(storage, 'identity-1', t0 + 1000);
  assert.equal(second.failures, 2);
  assert.equal(backoffRemainingMs(second, t0 + 1000), 2000);

  // Persisted state holds counters only, never secrets.
  const persisted = [...storage.map.values()][0];
  assert.equal(persisted.includes('passphrase'), false);

  resetUnlockBackoff(storage, 'identity-1');
  assert.equal(readBackoffState(storage, 'identity-1'), null);
  assert.equal(recordFailedUnlock(storage, 'identity-1', t0).failures, 1, 'count restarts after reset');

  const corrupt = memoryStorage();
  corrupt.setItem('templog.unlock-backoff-v1:identity-2', 'not json');
  assert.equal(readBackoffState(corrupt, 'identity-2'), null);
});

test('passphrase guidance enforces the 12-character minimum with strength suggestions', () => {
  const short = assessPassphrase('Ab1!');
  assert.equal(short.meetsMinimum, false);
  assert.match(short.suggestions[0], /at least 12 characters/);

  const plain = assessPassphrase('abcdefghijkl');
  assert.equal(plain.meetsMinimum, true);
  assert.ok(plain.suggestions.some((item) => item.includes('upper-case')));
  assert.ok(plain.suggestions.some((item) => item.includes('number')));
  assert.ok(plain.suggestions.some((item) => item.includes('symbol')));

  const strong = assessPassphrase('Correct-Horse-Battery-9');
  assert.equal(strong.meetsMinimum, true);
  assert.deepEqual(strong.suggestions, []);
});

test('recovery restores the same identity and rotation invalidates the used recovery key', async () => {
  assert.equal(KEY_KDF_ITERATIONS, 600_000, 'PBKDF2 iterations stay fixed (spec 12.1)');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const oldPassphrase = 'old-passphrase-1A!';
  const newPassphrase = 'new-passphrase-2B!';
  const oldRecoveryKey = generateRecoveryKey();
  const oldRecoveryEnvelope = await createRecoveryEnvelope(privateKey, oldRecoveryKey);

  // Personal recovery with the old key restores the existing private key.
  // (pemFromBytes omits Node's trailing newline, so compare trimmed PEMs.)
  const samePem = (a: string, b: string) => a.trim() === b.trim();
  const recovered = await unlockWithRecoveryKey(oldRecoveryEnvelope, oldRecoveryKey);
  assert.equal(samePem(recovered, privateKey), true);

  // Rotation (as AdminKeySetup.recoverKey now performs): re-protect the same
  // key under the new passphrase and a freshly issued recovery key.
  const replacementRecoveryKey = generateRecoveryKey();
  assert.notEqual(replacementRecoveryKey, oldRecoveryKey);
  const newRecoveryEnvelope = await createRecoveryEnvelope(recovered, replacementRecoveryKey);
  const newPassphraseEnvelope = await createPassphraseEnvelope(recovered, newPassphrase);

  // The used recovery key is rejected against the rotated envelope, and the
  // replacement restores the identical identity (same private key).
  await assert.rejects(unlockWithRecoveryKey(newRecoveryEnvelope, oldRecoveryKey));
  assert.equal(samePem(await unlockWithRecoveryKey(newRecoveryEnvelope, replacementRecoveryKey), privateKey), true);
  assert.equal(samePem(await unlockWithPassphrase(newPassphraseEnvelope, newPassphrase), privateKey), true);
  await assert.rejects(unlockWithPassphrase(newPassphraseEnvelope, oldPassphrase));
});
