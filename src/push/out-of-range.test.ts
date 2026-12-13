import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { countOutOfRange, formatNewUploadBody, isValidReadingLimits, type ReadingLimits } from './out-of-range.js';
import { encryptSession, toBase64Url, type SessionKeyRecipient } from '../readings/session-crypto.js';

const limits: ReadingLimits = {
  '1': { temp: { min: -20, max: -15 }, product: { min: -5, max: 5 } },
  '2': { temp: { min: 0, max: 4 } },
};

const value = (v: number) => ({ state: 'value', value: v, history: [] });

test('counts only value cells outside their configured limits', () => {
  const payload = {
    rows: [
      // temp below min (count), product above max (count)
      { number: 1, temp: value(-21), product: value(6) },
      // temp in range, product empty (not counted)
      { number: 2, temp: value(2), product: { state: 'empty', history: [] } },
      // row without limits (not checked), not-recorded temp
      { number: 3, temp: value(99), product: { state: 'not-recorded', history: [] } },
    ],
  };
  assert.deepEqual(countOutOfRange(payload, limits), { count: 2, checked: 3 });
});

test('bounds are inclusive and malformed inputs never produce a count', () => {
  const onBounds = { rows: [{ number: 1, temp: value(-20), product: value(5) }] };
  assert.deepEqual(countOutOfRange(onBounds, limits), { count: 0, checked: 2 });

  assert.equal(countOutOfRange(null, limits), null);
  assert.equal(countOutOfRange({ rows: 'nope' }, limits), null);
  assert.equal(countOutOfRange({ rows: [{ number: 1, temp: value(0) }] }, {}), null);
  assert.equal(countOutOfRange({ rows: [{ number: 1, temp: value(0) }] }, null), null);
  assert.equal(countOutOfRange({ rows: [{ number: 1, temp: value(0) }] }, { '1': { temp: { min: 5, max: 1 } } }), null);
  // Non-finite and non-number values are skipped, not counted.
  assert.equal(countOutOfRange({ rows: [{ number: 1, temp: { state: 'value', value: 'x' } }] }, limits), null);
  assert.equal(countOutOfRange({ rows: [] }, limits), null);
});

test('rows fall back to their position when number is absent', () => {
  const payload = { rows: [{ temp: value(10) }, { temp: value(1) }] };
  assert.deepEqual(countOutOfRange(payload, limits), { count: 1, checked: 2 });
});

test('limits validation rejects bad rows, ranges, and fields', () => {
  assert.equal(isValidReadingLimits({}), true);
  assert.equal(isValidReadingLimits(limits), true);
  assert.equal(isValidReadingLimits({ '0': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '51': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '01': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '1': { temp: { min: 2, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '1': {} }), false);
  assert.equal(isValidReadingLimits({ '1': { other: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits(null), false);
  assert.equal(isValidReadingLimits([]), false);
});

test('formatNewUploadBody is generic without a count', () => {
  assert.equal(formatNewUploadBody(null), 'A new session arrived.');
  assert.equal(formatNewUploadBody(0), 'A new session arrived. 0 readings out of range.');
  assert.equal(formatNewUploadBody(1), 'A new session arrived. 1 reading out of range.');
  assert.equal(formatNewUploadBody(3), 'A new session arrived. 3 readings out of range.');
});

// --- public/push-alert.js + service-worker.js in a vm sandbox ---

function pem(bytes: ArrayBuffer, label: string): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
}

async function makeManagerKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  return {
    publicKeyPem: pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY'),
    privateKeyPem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
  };
}

type ShownNotification = { title: string; options: { body: string; tag: string } };

function loadServiceWorker(options: {
  fetchHandler?: (url: string, init?: RequestInit) => Promise<unknown>;
  indexedDB?: unknown;
}) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const shown: ShownNotification[] = [];
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  const pushAlertSource = readFileSync(new URL('../../public/push-alert.js', import.meta.url), 'utf8');
  const workerSource = readFileSync(new URL('../../public/service-worker.js', import.meta.url), 'utf8');

  const sandbox: Record<string, unknown> = {
    console,
    atob,
    btoa,
    URL,
    Uint8Array,
    ArrayBuffer,
    DataView,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    fetch: async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init });
      if (!options.fetchHandler) throw new Error(`unexpected fetch ${url}`);
      return options.fetchHandler(url, init);
    },
    importScripts: () => { vm.runInContext(pushAlertSource, context); },
    caches: {
      open: async () => ({ addAll: async () => undefined }),
      keys: async () => [],
      delete: async () => true,
      match: async () => undefined,
    },
    addEventListener: (name: string, fn: (event: unknown) => void) => { listeners[name] = fn; },
    skipWaiting: () => undefined,
    location: { origin: 'http://localhost' },
    clients: {
      claim: async () => undefined,
      matchAll: async () => [],
      openWindow: async () => undefined,
    },
    registration: {
      pushManager: { getSubscription: async () => ({ endpoint: 'https://push.example/sub-1' }) },
      showNotification: async (title: string, opts: ShownNotification['options']) => { shown.push({ title, options: opts }); },
    },
  };
  if (options.indexedDB !== undefined) sandbox.indexedDB = options.indexedDB;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(workerSource, context);

  async function firePush(payload: Record<string, unknown>) {
    let waited: Promise<unknown> | undefined;
    listeners.push({
      data: { json: () => payload, text: () => JSON.stringify(payload) },
      waitUntil: (promise: Promise<unknown>) => { waited = promise; },
    });
    await waited;
  }
  return { shown, fetchCalls, firePush, sandbox };
}

test('worker keeps new-upload generic without enrolled material', async () => {
  const { shown, fetchCalls, firePush } = loadServiceWorker({});
  await firePush({ event: 'new-upload', sessionId: '123e4567-e89b-42d3-a456-426614174000', title: 'TempLog', body: 'A new session arrived.', url: '/' });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.body, 'A new session arrived.');
  assert.equal(shown[0].options.tag, 'templog-new-upload');
  assert.equal(fetchCalls.filter(call => call.url.includes('background-bundle')).length, 0);
});

test('worker shows reminder text verbatim and fetches nothing', async () => {
  const { shown, fetchCalls, firePush } = loadServiceWorker({});
  await firePush({ event: 'recording-reminder', kind: 'follow-up', title: 'TempLog', body: "Reminder: this hour's cooler readings are not recorded yet.", url: '/' });
  assert.equal(shown[0].options.body, "Reminder: this hour's cooler readings are not recorded yet.");
  assert.equal(shown[0].options.tag, 'templog-recording-reminder');
  assert.equal(fetchCalls.length, 0);
});

test('worker decrypts in the background and reports the out-of-range count when enrolled', async () => {
  const manager = await makeManagerKeyPair();
  const payload = {
    version: 1,
    hourSlot: '2026-12-07T12:00:00.000Z',
    rows: [
      { number: 1, temp: value(-25), product: value(0) },
      { number: 2, temp: value(2), product: { state: 'empty', history: [] } },
    ],
  };
  const recipient: SessionKeyRecipient = { managerIdentityId: 'manager-1', publicKeyPem: manager.publicKeyPem };
  const envelope = await encryptSession(payload, [recipient]);

  // Device-local enrolment exactly as background-decryption.ts stores it.
  const deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const pemBytes = Uint8Array.from(atob(manager.privateKeyPem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')), c => c.charCodeAt(0));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, deviceKey, pemBytes);
  const rows = new Map<string, unknown>([
    ['device-key', { id: 'device-key', key: deviceKey }],
    ['record', { id: 'record', ciphertext: toBase64Url(new Uint8Array(ciphertext)), iv: toBase64Url(iv), limits, enrolledAt: '2026-12-07T00:00:00.000Z' }],
  ]);
  const fakeDb = {
    transaction: () => ({
      objectStore: () => ({
        get: (id: string) => {
          const request: { result?: unknown; onsuccess?: (() => void) | null; onerror?: unknown } = { result: rows.get(id) };
          queueMicrotask(() => request.onsuccess?.());
          return request;
        },
      }),
    }),
    close: () => undefined,
  };
  const fakeIndexedDB = {
    open: () => {
      const request: { result: typeof fakeDb; onsuccess?: (() => void) | null; onerror?: unknown; onupgradeneeded?: unknown } = { result: fakeDb };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };

  const { shown, fetchCalls, firePush } = loadServiceWorker({
    indexedDB: fakeIndexedDB,
    fetchHandler: async (url) => {
      assert.equal(url, '/api/push/background-bundle');
      return { ok: true, json: async () => ({ sessionId: '123e4567-e89b-42d3-a456-426614174000', snapshotVersion: 1, envelope }) };
    },
  });
  await firePush({ event: 'new-upload', sessionId: '123e4567-e89b-42d3-a456-426614174000', title: 'TempLog', body: 'A new session arrived.', url: '/' });
  assert.equal(fetchCalls.length, 1);
  assert.equal(shown[0].options.body, 'A new session arrived. 1 reading out of range.');
});
