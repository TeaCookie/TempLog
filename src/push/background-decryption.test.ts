import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBackgroundDecryption,
  type BackgroundDecryptionStorage,
  type BackgroundRecord,
} from './background-decryption.js';

function pem(bytes: ArrayBuffer, label: string): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
}

async function makeManagerPrivateKeyPem(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  return pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY');
}

function memoryStorage() {
  let deviceKey: CryptoKey | undefined;
  let record: BackgroundRecord | undefined;
  const storage: BackgroundDecryptionStorage = {
    async getDeviceKey() { return deviceKey; },
    async putDeviceKey(key) { deviceKey = key; },
    async getRecord() { return record; },
    async putRecord(next) { record = next; },
    async clearAll() { deviceKey = undefined; record = undefined; },
  };
  return {
    storage,
    peek: () => ({ deviceKey, record }),
  };
}

const limits = { '1': { temp: { min: -20, max: -15 } } };

test('enrollment stores a non-exportable device key and round-trips the manager key', async () => {
  const { storage, peek } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();

  assert.equal(await background.isEnrolled(), false);
  await background.enroll(privateKeyPem, limits);

  assert.equal(await background.isEnrolled(), true);
  assert.equal(peek().deviceKey?.extractable, false);
  assert.deepEqual(peek().record?.limits, limits);
  assert.equal(typeof peek().record?.ciphertext, 'string');
  assert.equal(typeof peek().record?.iv, 'string');
  assert.equal(await background.decryptManagerKey(), privateKeyPem);
  assert.deepEqual(await background.getLimits(), limits);
});

test('enrollment rejects invalid limits and invalid key material', async () => {
  const { storage } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();

  await assert.rejects(() => background.enroll(privateKeyPem, { '1': { temp: { min: 5, max: 1 } } }), /limits are invalid/);
  await assert.rejects(() => background.enroll('not a pem', limits), /unlocked admin key/);
  assert.equal(await background.isEnrolled(), false);
});

test('limits can be updated without re-enrollment, and clear wipes material', async () => {
  const { storage } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();
  await background.enroll(privateKeyPem, limits);

  const updated = { '2': { product: { min: 0, max: 4 } } };
  await background.updateLimits(updated);
  assert.deepEqual(await background.getLimits(), updated);
  assert.equal(await background.decryptManagerKey(), privateKeyPem);

  await background.clear();
  assert.equal(await background.isEnrolled(), false);
  assert.equal(await background.getLimits(), undefined);
  await assert.rejects(() => background.decryptManagerKey(), /not enrolled/);
  await assert.rejects(() => background.updateLimits(limits), /not enrolled/);
  // Clearing twice is idempotent.
  await background.clear();
});
