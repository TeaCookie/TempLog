import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptSession, encryptSession, SESSION_PLAINTEXT_SIZE, SESSION_UPLOAD_SIZE } from './session-crypto.js';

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
    const encoded = btoa(binary).match(/.{1,64}/g)!.join('\\n');
    return `-----BEGIN ${label}-----\\n${encoded}\\n-----END ${label}-----`;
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
  const pem = `-----BEGIN PUBLIC KEY-----\\n${btoa(binary)}\\n-----END PUBLIC KEY-----`;
  await assert.rejects(() => encryptSession({ value: 'x'.repeat(70_000) }, pem), /too large/);
});
