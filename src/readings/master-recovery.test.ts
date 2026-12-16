import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unlockWithPassphrase, unlockWithRecoveryKey } from './admin-key-crypto.js';
import {
  buildMasterRecoveryWraps,
  createInitialOwnerKeyMaterial,
  createMasterEnvelopeFromPrivateKey,
  createMasterRecoveryEnvelope,
  createSuccessorOwnerKeyMaterial,
  generateMasterRecoveryKey,
  unlockWithMasterRecoveryKey,
  verifyMasterRecoveryWrapsForManager,
} from './master-recovery.js';
import { decryptSession, encryptSession, getManagerKeyId, type EncryptedSession } from './session-crypto.js';

function pem(bytes: ArrayBuffer, label: string): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
}

async function makeManager(managerIdentityId: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicKeyPem = pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY');
  return {
    managerIdentityId,
    publicKeyPem,
    privateKeyPem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
    keyId: await getManagerKeyId(publicKeyPem),
  };
}

const PAYLOAD = { rows: [], hourSlot: '2026-12-07T12:00:00.000Z' };
const RETAINED_ID = '11111111-2222-4333-8444-555555555555';
const EXPIRED_ID = '11111111-2222-4333-8444-555555555556';
const NOW = new Date('2026-12-12T12:00:00.000Z');

test('master recovery envelope unlocks only with the offline master key', async () => {
  const owner = await makeManager('manager-old-owner');
  const masterKey = generateMasterRecoveryKey();
  assert.match(masterKey, /^[A-Za-z0-9_-]{43}$/);
  const envelope = await createMasterRecoveryEnvelope(owner.privateKeyPem, masterKey);
  assert.equal(await unlockWithMasterRecoveryKey(envelope, masterKey), owner.privateKeyPem);
  await assert.rejects(unlockWithMasterRecoveryKey(envelope, generateMasterRecoveryKey()));
});

test('initial owner key material carries passphrase, personal recovery, and master envelopes', async () => {
  const masterKey = generateMasterRecoveryKey();
  const initial = await createInitialOwnerKeyMaterial({ passphrase: 'owner-passphrase-123', masterKey });
  assert.equal(initial.keyId, await getManagerKeyId(initial.publicKeyPem));
  assert.equal(await unlockWithPassphrase(initial.passphraseEnvelope, 'owner-passphrase-123'), initial.privateKeyPem);
  assert.equal(await unlockWithRecoveryKey(initial.recoveryEnvelope, initial.personalRecoveryKey), initial.privateKeyPem);
  assert.equal(await unlockWithMasterRecoveryKey(initial.masterRecoveryEnvelope, masterKey), initial.privateKeyPem);
  await assert.rejects(unlockWithMasterRecoveryKey(initial.masterRecoveryEnvelope, generateMasterRecoveryKey()));
});

test('master envelope from an existing unlocked private key unlocks only with the operator master key', async () => {
  const owner = await makeManager('manager-bootstrap-owner');
  const masterKey = generateMasterRecoveryKey();
  const envelope = await createMasterEnvelopeFromPrivateKey(owner.privateKeyPem, masterKey);
  assert.equal(await unlockWithMasterRecoveryKey(envelope, masterKey), owner.privateKeyPem);
  await assert.rejects(unlockWithMasterRecoveryKey(envelope, generateMasterRecoveryKey()));
  // The envelope carries ciphertext only, never the master key itself.
  assert.equal(JSON.stringify(envelope).includes(masterKey), false);
});

test('successor key material carries new passphrase, personal recovery, and master envelopes', async () => {
  const masterKey = generateMasterRecoveryKey();
  const successor = await createSuccessorOwnerKeyMaterial({ passphrase: 'brand-new-passphrase', masterKey });
  assert.equal(successor.keyId, await getManagerKeyId(successor.publicKeyPem));
  assert.equal(await unlockWithPassphrase(successor.passphraseEnvelope, 'brand-new-passphrase'), successor.privateKeyPem);
  assert.equal(await unlockWithRecoveryKey(successor.recoveryEnvelope, successor.personalRecoveryKey), successor.privateKeyPem);
  assert.equal(await unlockWithMasterRecoveryKey(successor.masterRecoveryEnvelope, masterKey), successor.privateKeyPem);
  await assert.rejects(unlockWithPassphrase(successor.passphraseEnvelope, 'old-passphrase'));
});

test('offline builder rewraps retained sessions for successor and remaining managers without touching payloads or expired envelopes', async () => {
  const oldOwner = await makeManager('manager-old-owner');
  const second = await makeManager('manager-second');
  const masterKey = generateMasterRecoveryKey();
  const masterEnvelope = await createMasterRecoveryEnvelope(oldOwner.privateKeyPem, masterKey);
  const successorMaterial = await createSuccessorOwnerKeyMaterial({ passphrase: 'brand-new-passphrase', masterKey });
  const successor = {
    managerIdentityId: 'manager-successor-owner',
    publicKeyPem: successorMaterial.publicKeyPem,
    privateKeyPem: successorMaterial.privateKeyPem,
  };

  const retainedEnvelope = await encryptSession(PAYLOAD, [
    { managerIdentityId: oldOwner.managerIdentityId, publicKeyPem: oldOwner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ]);
  // Expired garbage envelope: builder must skip it without unwrapping.
  const garbageEnvelope: EncryptedSession = { version: 2, iv: 'AAAA', ciphertext: 'AAAA', wraps: [] };
  const sessions = [
    { id: RETAINED_ID, envelope: retainedEnvelope, hourSlot: '2026-12-11T12:00:00.000Z' },
    { id: EXPIRED_ID, envelope: garbageEnvelope, hourSlot: '2026-09-01T12:00:00.000Z' },
  ];
  const targets = [
    { managerIdentityId: successor.managerIdentityId, publicKeyPem: successor.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ];

  await assert.rejects(buildMasterRecoveryWraps({
    sessions, masterKey: generateMasterRecoveryKey(), masterEnvelope,
    oldOwnerManagerIdentityId: oldOwner.managerIdentityId, targetManagers: targets, now: NOW,
  }));

  const built = await buildMasterRecoveryWraps({
    sessions, masterKey, masterEnvelope,
    oldOwnerManagerIdentityId: oldOwner.managerIdentityId, targetManagers: targets, now: NOW,
  });
  assert.deepEqual(built.retainedSessionIds, [RETAINED_ID]);
  assert.deepEqual(built.expiredSessionIds, [EXPIRED_ID]);
  assert.equal(built.stagedWraps.length, 2);
  assert.ok(built.sessionKeyHashes[RETAINED_ID]);

  await verifyMasterRecoveryWrapsForManager(built.stagedWraps, {
    managerIdentityId: successor.managerIdentityId,
    privateKeyPem: successor.privateKeyPem,
    sessionKeyHashes: built.sessionKeyHashes,
  });
  await assert.rejects(verifyMasterRecoveryWrapsForManager(built.stagedWraps, {
    managerIdentityId: successor.managerIdentityId,
    privateKeyPem: second.privateKeyPem,
    sessionKeyHashes: built.sessionKeyHashes,
  }));

  const tampered = built.stagedWraps.map(wrap => wrap.managerIdentityId === successor.managerIdentityId
    ? { ...wrap, wrappedKey: (wrap.wrappedKey[0] === 'A' ? 'B' : 'A') + wrap.wrappedKey.slice(1) }
    : wrap);
  await assert.rejects(verifyMasterRecoveryWrapsForManager(tampered, {
    managerIdentityId: successor.managerIdentityId,
    privateKeyPem: successor.privateKeyPem,
    sessionKeyHashes: built.sessionKeyHashes,
  }));

  const updated: EncryptedSession = {
    version: 2,
    iv: retainedEnvelope.iv,
    ciphertext: retainedEnvelope.ciphertext,
    wraps: built.stagedWraps.map(({ managerIdentityId, keyId, wrappedKey }) => ({ managerIdentityId, keyId, wrappedKey })),
  };
  assert.equal(updated.ciphertext, retainedEnvelope.ciphertext);
  assert.deepEqual(
    await decryptSession(updated, successor.privateKeyPem, { managerIdentityId: successor.managerIdentityId }),
    PAYLOAD,
  );
  assert.deepEqual(
    await decryptSession(updated, second.privateKeyPem, { managerIdentityId: second.managerIdentityId }),
    PAYLOAD,
  );
  await assert.rejects(decryptSession(updated, oldOwner.privateKeyPem, { managerIdentityId: oldOwner.managerIdentityId }));
});
