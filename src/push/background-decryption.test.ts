import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBackgroundDecryption,
  type BackgroundDecryptionStorage,
  type BackgroundRecord,
} from './background-decryption.js';
import type { ReadingLimits } from './out-of-range.js';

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
  return { storage, peek: () => ({ deviceKey, record }) };
}

const limits: ReadingLimits = { '1': { temp: { min: -20, max: -10 } } };

test('enrolls the unlocked manager key under a non-exportable device key and releases it locally', async () => {
  const { storage, peek } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();

  assert.equal(await background.isEnrolled(), false);
  await background.enroll(privateKeyPem, limits);

  assert.equal(await background.isEnrolled(), true);
  assert.equal(peek().deviceKey?.extractable, false);
  assert.deepEqual(await background.getLimits(), limits);
  assert.equal(await background.decryptManagerKey(), privateKeyPem);
});

test('updateLimits replaces only the limits and keeps the enrolled key', async () => {
  const { storage } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();
  await background.enroll(privateKeyPem, limits);

  const next: ReadingLimits = { '2': { product: { min: 0, max: 4 } } };
  await background.updateLimits(next);
  assert.deepEqual(await background.getLimits(), next);
  assert.equal(await background.decryptManagerKey(), privateKeyPem);
});

test('clear wipes the device key and the encrypted copy', async () => {
  const { storage, peek } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  await background.enroll(await makeManagerPrivateKeyPem(), limits);

  await background.clear();
  assert.equal(await background.isEnrolled(), false);
  assert.equal(peek().deviceKey, undefined);
  assert.equal(peek().record, undefined);
  await assert.rejects(() => background.decryptManagerKey(), /not enrolled/);
  // Clearing again is a no-op, not an error.
  await background.clear();
});

test('refuses to enroll invalid limits or a non-key PEM, and stores nothing', async () => {
  const { storage, peek } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  const privateKeyPem = await makeManagerPrivateKeyPem();

  await assert.rejects(
    () => background.enroll(privateKeyPem, { '51': { temp: { min: 0, max: 1 } } }),
    /limits are invalid/,
  );
  await assert.rejects(
    () => background.enroll('-----BEGIN PRIVATE KEY-----\naGVsbG8=\n-----END PRIVATE KEY-----', limits),
    /unlocked admin key/,
  );
  assert.equal(peek().deviceKey, undefined);
  assert.equal(peek().record, undefined);
  assert.equal(await background.isEnrolled(), false);
});

test('updateLimits before enrollment is rejected', async () => {
  const { storage } = memoryStorage();
  const background = createBackgroundDecryption(storage);
  await assert.rejects(() => background.updateLimits(limits), /not enrolled/);
  assert.equal(await background.getLimits(), undefined);
});
