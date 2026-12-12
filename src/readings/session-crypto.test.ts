import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptSession, encryptSession, fromBase64Url, SESSION_PLAINTEXT_SIZE, SESSION_UPLOAD_SIZE } from './session-crypto.js';
import { buildSnapshotPayload, type LocalSessionState } from './local-session-store.js';

test('session encryption round-trips a complete payload in a fixed-size ciphertext', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicDer = await crypto.subtle.exportKey('spki', pair.publicKey);
  const privateDer = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const pem = (bytes: ArrayBuffer, label: string) => {
    const binary = String.fromCharCode(...new Uint8Array(bytes));
    const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
    return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
  };
  const original = {
    rows: [{ number: 1, temp: { state: 'value', value: -16.4, history: [{ value: -16.4, recordedAt: '2026-12-07T12:00:00.000Z' }] }, product: { state: 'empty', history: [] } }],
    hourSlot: '2026-12-07T12:00:00.000Z',
  };
  const encrypted = await encryptSession(original, pem(publicDer, 'PUBLIC KEY'));
  assert.equal(encrypted.ciphertext.length, Math.ceil(SESSION_UPLOAD_SIZE * 4 / 3));
  assert.equal(encrypted.iv.length, 16);
  assert.equal(encrypted.wrappedKey.length, 342);
  assert.equal(SESSION_PLAINTEXT_SIZE, 65_536);
  assert.deepEqual(await decryptSession(encrypted, pem(privateDer, 'PRIVATE KEY')), original);
});

test('session encryption rejects payloads that exceed the fixed envelope capacity', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicDer = await crypto.subtle.exportKey('spki', pair.publicKey);
  const binary = String.fromCharCode(...new Uint8Array(publicDer));
  const pem = `-----BEGIN PUBLIC KEY-----\n${btoa(binary)}\n-----END PUBLIC KEY-----`;
  await assert.rejects(() => encryptSession({ value: 'x'.repeat(70_000) }, pem), /too large/);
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
  const ciphertextLengths = new Set<number>();
  const payloads = [0, 1, 25, 50].map(filled => buildSnapshotPayload(stateWithFilledRows(filled)));
  for (const payload of payloads) {
    const encrypted = await encryptSession(payload, publicPem);
    // 64 KiB padded plaintext + 16-byte GCM tag, whatever the fill level.
    assert.equal(fromBase64Url(encrypted.ciphertext).length, SESSION_UPLOAD_SIZE);
    assert.equal(SESSION_UPLOAD_SIZE, 65_552);
    assert.equal(encrypted.ciphertext.length, 87_403);
    assert.equal(fromBase64Url(encrypted.iv).length, 12);
    assert.equal(fromBase64Url(encrypted.wrappedKey).length, 256);
    ciphertextLengths.add(fromBase64Url(encrypted.ciphertext).length);
  }
  assert.deepEqual([...ciphertextLengths], [SESSION_UPLOAD_SIZE]);
  // The fullest payload still decrypts back to the complete replacement.
  const fullest = await encryptSession(payloads[payloads.length - 1], publicPem);
  assert.deepEqual(await decryptSession(fullest, privatePem), payloads[payloads.length - 1]);
});
