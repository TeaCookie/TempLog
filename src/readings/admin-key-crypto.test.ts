import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFingerprints,
  fingerprintSetMatches,
  getPublicKeyFingerprint,
  getPublicKeyKeyId,
  normalizeFingerprint,
  parsePinnedManagerKeys,
  pinnedManagerKeysMatch,
  serializePinnedManagerKeys,
  verifyAdminKeyPair,
} from './admin-key-crypto';

test('public key fingerprint matches the SHA-256 digest of its DER public key', async () => {
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const der = createPublicKey(publicKey).export({ format: 'der', type: 'spki' });
  const expected = createHash('sha256').update(der).digest('hex').toUpperCase().match(/.{1,4}/g)!.join(' ');
  assert.equal(await getPublicKeyFingerprint(publicKey), expected);
});

test('fingerprint normalization ignores grouping and letter case', () => {
  assert.equal(normalizeFingerprint('a1b2 C3d4: 00ff'), 'A1B2C3D400FF');
});

test('compact key ID matches the normalized fingerprint', async () => {
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const keyId = await getPublicKeyKeyId(publicKey);
  assert.equal(keyId, normalizeFingerprint(await getPublicKeyFingerprint(publicKey)));
  assert.match(keyId, /^[A-F0-9]{64}$/);
});

test('pinned manager set round-trips and detects added or removed managers', () => {
  const owner = { managerIdentityId: 'manager-owner', keyId: 'A'.repeat(64) };
  const second = { managerIdentityId: 'manager-second', keyId: 'B'.repeat(64) };
  const serialized = serializePinnedManagerKeys([second, owner]);
  const pinned = parsePinnedManagerKeys(serialized);
  assert.equal(pinnedManagerKeysMatch(pinned, [owner, second]), true);
  assert.equal(pinnedManagerKeysMatch(pinned, [owner]), false);
  assert.equal(pinnedManagerKeysMatch(pinned, [owner, { managerIdentityId: 'manager-second', keyId: 'C'.repeat(64) }]), false);
  assert.deepEqual(parsePinnedManagerKeys('not json'), []);
  assert.deepEqual(parsePinnedManagerKeys(null), []);
});

test('fingerprint extraction finds grouped and compact fingerprints in entered text', () => {
  const grouped = 'A'.repeat(64).match(/.{1,4}/g)!.join(' ');
  assert.deepEqual(extractFingerprints(`${grouped} and ${'b'.repeat(64)}`), ['A'.repeat(64), 'B'.repeat(64)]);
  assert.deepEqual(extractFingerprints('no fingerprints here'), []);
});


test('entered fingerprint set must match the full downloaded set exactly', () => {
  const owner = 'A'.repeat(64);
  const second = 'B'.repeat(64);
  // Order, grouping, and letter case do not matter.
  assert.equal(fingerprintSetMatches([second.toLowerCase(), owner], [owner, second]), true);
  // Missing a manager, adding an extra value, or substituting one key all fail:
  // the recorder must pin the whole set their manager gave them out-of-band.
  assert.equal(fingerprintSetMatches([owner], [owner, second]), false);
  assert.equal(fingerprintSetMatches([owner, second, 'C'.repeat(64)], [owner, second]), false);
  assert.equal(fingerprintSetMatches([owner, 'C'.repeat(64)], [owner, second]), false);
  assert.equal(fingerprintSetMatches([], [owner]), false);
  assert.equal(fingerprintSetMatches([], []), false);
});

test('admin public key must match the unlocked private key', async () => {
  const first = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const second = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  await verifyAdminKeyPair(first.publicKey, first.privateKey);
  await assert.rejects(
    verifyAdminKeyPair(second.publicKey, first.privateKey),
    /does not match the unlocked private key/,
  );
});
