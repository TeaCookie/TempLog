import assert from 'node:assert/strict';
import { constants, createVerify } from 'node:crypto';
import { test } from 'node:test';
import {
  canonicalManagerDirectory,
  generateSigningKeyPair,
  parseManagerDirectory,
  signManagerDirectory,
  verifyManagerDirectory,
} from './owner-directory.js';

const managers = [
  { managerIdentityId: 'mgr-b', keyId: 'b'.repeat(64) },
  { managerIdentityId: 'mgr-a', keyId: 'a'.repeat(64) },
];

test('canonical directory sorts managers and normalizes fingerprints (server fixture)', () => {
  assert.equal(
    canonicalManagerDirectory(2, managers),
    `{"version":2,"managers":[{"managerIdentityId":"mgr-a","keyId":"${'A'.repeat(64)}"},{"managerIdentityId":"mgr-b","keyId":"${'B'.repeat(64)}"}]}`,
  );
});

test('directory parsing validates version and manager entries', () => {
  const parsed = parseManagerDirectory(canonicalManagerDirectory(3, managers));
  assert.equal(parsed?.version, 3);
  assert.equal(parsed?.managers.length, 2);
  assert.equal(parseManagerDirectory('not json'), null);
  assert.equal(parseManagerDirectory('{"version":0,"managers":[]}'), null);
  assert.equal(parseManagerDirectory('{"version":1,"managers":[{"managerIdentityId":"x","keyId":"zz"}]}'), null);
});

test('owner signing keypair signs and verifies the directory; tampering fails', async () => {
  const { publicKeyPem, privateKeyPem, keyId } = await generateSigningKeyPair();
  assert.match(keyId, /^[A-F0-9]{64}$/);
  const canonical = canonicalManagerDirectory(1, managers);
  const signature = await signManagerDirectory(privateKeyPem, canonical);
  assert.equal(await verifyManagerDirectory(publicKeyPem, canonical, signature), true);
  // Interop: the server verifies with Node crypto (RSA-PSS, digest salt length).
  const verifier = createVerify('RSA-SHA256');
  verifier.update(canonical, 'utf8');
  assert.equal(verifier.verify(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
    Buffer.from(signature, 'base64url'),
  ), true);
  assert.equal(await verifyManagerDirectory(publicKeyPem, `${canonical} `, signature), false);
  const other = await generateSigningKeyPair();
  assert.equal(await verifyManagerDirectory(other.publicKeyPem, canonical, signature), false);
});
