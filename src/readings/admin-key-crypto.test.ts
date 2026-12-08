import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPublicKeyFingerprint, normalizeFingerprint } from './admin-key-crypto';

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
