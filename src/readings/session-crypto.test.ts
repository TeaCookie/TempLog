import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decryptSession,
  encryptSession,
  fromBase64Url,
  getManagerKeyId,
  hashSessionKey,
  rewrapEnvelopeSessionKey,
  unwrapEnvelopeSessionKey,
  verifySessionKeyWrap,
  SESSION_PLAINTEXT_SIZE,
  SESSION_UPLOAD_SIZE,
  toBase64Url,
  type EncryptedSessionV1,
} from './session-crypto.js';
import { buildSnapshotPayload, type LocalSessionState } from './local-session-store.js';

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
  const privateKeyPem = pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY');
  return {
    managerIdentityId,
    publicKeyPem,
    privateKeyPem,
    keyId: await getManagerKeyId(publicKeyPem),
  };
}

const original = {
  rows: [{ number: 1, temp: { state: 'value', value: -16.4, history: [{ value: -16.4, recordedAt: '2026-12-07T12:00:00.000Z' }] }, product: { state: 'empty', history: [] } }],
  hourSlot: '2026-12-07T12:00:00.000Z',
};

/** Build a legacy v1 envelope exactly as the pre-v2 implementation did. */
async function encryptSessionV1(payload: unknown, publicKeyPem: string): Promise<EncryptedSessionV1> {
  const publicKeyBytes = Uint8Array.from(atob(publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '')), c => c.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey('spki', publicKeyBytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const aesRaw = crypto.getRandomValues(new Uint8Array(32));
  const aesKey = await crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const padded = new Uint8Array(SESSION_PLAINTEXT_SIZE);
  new DataView(padded.buffer).setUint32(0, json.byteLength);
  padded.set(json, 4);
  padded.set(crypto.getRandomValues(new Uint8Array(SESSION_PLAINTEXT_SIZE - json.byteLength - 4)), json.byteLength + 4);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, padded);
  const wrappedKey = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, aesRaw);
  return { version: 1, wrappedKey: toBase64Url(new Uint8Array(wrappedKey)), iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

test('v2 encryption wraps one key per manager and every manager decrypts the fixed-size payload', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const encrypted = await encryptSession(original, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ]);
  assert.equal(encrypted.version, 2);
  assert.equal(encrypted.ciphertext.length, Math.ceil(SESSION_UPLOAD_SIZE * 4 / 3));
  assert.equal(encrypted.iv.length, 16);
  assert.equal(encrypted.wraps.length, 2);
  assert.deepEqual(encrypted.wraps.map(wrap => wrap.managerIdentityId).sort(), ['manager-owner', 'manager-second']);
  assert.equal(encrypted.wraps.find(wrap => wrap.managerIdentityId === owner.managerIdentityId)?.keyId, owner.keyId);
  assert.equal(encrypted.wraps.find(wrap => wrap.managerIdentityId === second.managerIdentityId)?.keyId, second.keyId);
  assert.equal(encrypted.wraps[0].wrappedKey.length, 342);
  assert.equal(SESSION_PLAINTEXT_SIZE, 65_536);
  assert.deepEqual(await decryptSession(encrypted, owner.privateKeyPem, { managerIdentityId: owner.managerIdentityId }), original);
  assert.deepEqual(await decryptSession(encrypted, second.privateKeyPem, { keyId: second.keyId }), original);
});

test('a wrong manager key cannot unwrap a v2 envelope, and selector mismatch fails closed', async () => {
  const owner = await makeManager('manager-owner');
  const outsider = await makeManager('manager-outsider');
  const encrypted = await encryptSession(original, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptSession(encrypted, outsider.privateKeyPem));
  await assert.rejects(() => decryptSession(encrypted, owner.privateKeyPem, { managerIdentityId: outsider.managerIdentityId }));
  await assert.rejects(() => decryptSession(encrypted, owner.privateKeyPem, { keyId: outsider.keyId }));
});

test('tampering with ciphertext or a wrap is rejected', async () => {
  const owner = await makeManager('manager-owner');
  const encrypted = await encryptSession(original, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  const tamperedCiphertext = {
    ...encrypted,
    ciphertext: (encrypted.ciphertext[0] === 'A' ? 'B' : 'A') + encrypted.ciphertext.slice(1),
  };
  await assert.rejects(() => decryptSession(tamperedCiphertext, owner.privateKeyPem));
  const tamperedWrap = {
    ...encrypted,
    wraps: encrypted.wraps.map(wrap => ({
      ...wrap,
      wrappedKey: (wrap.wrappedKey[0] === 'A' ? 'B' : 'A') + wrap.wrappedKey.slice(1),
    })),
  };
  await assert.rejects(() => decryptSession(tamperedWrap, owner.privateKeyPem));
  const tamperedIv = { ...encrypted, iv: (encrypted.iv[0] === 'A' ? 'B' : 'A') + encrypted.iv.slice(1) };
  await assert.rejects(() => decryptSession(tamperedIv, owner.privateKeyPem));
});

test('version 1 envelopes still decrypt after the v2 change', async () => {
  const owner = await makeManager('manager-owner');
  const legacy = await encryptSessionV1(original, owner.publicKeyPem);
  assert.deepEqual(await decryptSession(legacy, owner.privateKeyPem), original);
});

test('rewrapping a v1 envelope adds a second manager without re-encrypting the payload', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const legacy = await encryptSessionV1(original, owner.publicKeyPem);
  const { rawKeyHash, wraps } = await rewrapEnvelopeSessionKey(legacy, owner.privateKeyPem, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ]);
  const migrated = { version: 2 as const, iv: legacy.iv, ciphertext: legacy.ciphertext, wraps };
  // Payload must be byte-identical: access changed, ciphertext did not.
  assert.equal(migrated.ciphertext, legacy.ciphertext);
  assert.deepEqual(await decryptSession(migrated, second.privateKeyPem, { managerIdentityId: second.managerIdentityId }), original);
  assert.deepEqual(await decryptSession(migrated, owner.privateKeyPem), original);
  const secondWrap = wraps.find(wrap => wrap.managerIdentityId === second.managerIdentityId)!;
  assert.equal(await verifySessionKeyWrap(secondWrap.wrappedKey, second.privateKeyPem, rawKeyHash), true);
  assert.equal(await verifySessionKeyWrap(secondWrap.wrappedKey, owner.privateKeyPem, rawKeyHash), false);
  assert.equal(await hashSessionKey(await unwrapEnvelopeSessionKey(legacy, owner.privateKeyPem)), rawKeyHash);
});

test('rewrapping to a rotated key verifies only against the matching raw key hash', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const encrypted = await encryptSession(original, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  const { rawKeyHash, wraps } = await rewrapEnvelopeSessionKey(encrypted, owner.privateKeyPem, [
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ], { managerIdentityId: owner.managerIdentityId });
  const secondWrap = wraps[0];
  assert.equal(await verifySessionKeyWrap(secondWrap.wrappedKey, second.privateKeyPem, rawKeyHash), true);
  assert.equal(await verifySessionKeyWrap(secondWrap.wrappedKey, second.privateKeyPem, '0'.repeat(64)), false);
});

test('session encryption requires distinct manager recipients and rejects oversized payloads', async () => {
  const owner = await makeManager('manager-owner');
  await assert.rejects(() => encryptSession(original, []), /at least one/i);
  await assert.rejects(() => encryptSession(original, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]), /duplicate/i);
  await assert.rejects(
    () => encryptSession({ value: 'x'.repeat(70_000) }, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]),
    /too large/,
  );
});

function stateWithFilledRows(filledRows: number): LocalSessionState {
  const cells: LocalSessionState['cells'] = Array.from({ length: 50 }, () => ({}));
  for (let index = 0; index < filledRows; index += 1) {
    cells[index] = {
      temp: {
        state: 'value', value: -10 - index,
        history: [{ state: 'value', value: -10 - index, recordedAt: '2026-12-07T12:00:00.000Z' }],
      },
      product: { state: 'empty', history: [{ state: 'empty', recordedAt: '2026-12-07T12:00:00.000Z' }] },
    };
  }
  return {
    version: 1, sessionId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174000',
    hourSlot: '2026-12-07T12:00:00.000Z', deadline: '2026-12-07T14:00:00.000Z',
    cells, snapshotVersion: 1, lastSyncedVersion: 0, finishRequested: false, pendingEnvelope: null, syncedEnvelope: null,
  };
}

test('upload size is invariant to filled rows at every fill level (#21)', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const pem = (bytes: ArrayBuffer, label: string) => {
    const binary = String.fromCharCode(...new Uint8Array(bytes));
    const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
    return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
  };
  const publicPem = pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY');
  const privatePem = pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY');
  const recipients = [{ managerIdentityId: 'manager-a', publicKeyPem: publicPem }];
  const ciphertextLengths = new Set<number>();
  const payloads = [0, 1, 25, 50].map(filled => buildSnapshotPayload(stateWithFilledRows(filled)));
  for (const payload of payloads) {
    const encrypted = await encryptSession(payload, recipients);
    // 64 KiB padded plaintext + 16-byte GCM tag, whatever the fill level.
    assert.equal(fromBase64Url(encrypted.ciphertext).length, SESSION_UPLOAD_SIZE);
    assert.equal(SESSION_UPLOAD_SIZE, 65_552);
    assert.equal(encrypted.ciphertext.length, 87_403);
    assert.equal(fromBase64Url(encrypted.iv).length, 12);
    assert.equal(encrypted.wraps.length, 1);
    assert.equal(fromBase64Url(encrypted.wraps[0].wrappedKey).length, 256);
    ciphertextLengths.add(fromBase64Url(encrypted.ciphertext).length);
  }
  assert.deepEqual([...ciphertextLengths], [SESSION_UPLOAD_SIZE]);
  // The fullest payload still decrypts back to the complete replacement.
  const fullest = await encryptSession(payloads[payloads.length - 1], recipients);
  assert.deepEqual(await decryptSession(fullest, privatePem, { managerIdentityId: 'manager-a' }), payloads[payloads.length - 1]);
});
