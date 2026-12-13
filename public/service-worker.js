const CACHE_NAME = 'templog-push-v3';

try {
  importScripts('/push-alert.js');
} catch {
  // The counter below is unavailable; new-upload notices stay generic.
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(['/', '/manifest.webmanifest', '/icons/templog.svg'])),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
    )),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match('/')));
  }
});

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function openDb(name, version, storeName) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName)) {
        request.result.createObjectStore(storeName, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbGet(db, storeName, id) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function decryptSessionPayload(envelope, managerPrivateKeyPem) {
  const pemBase64 = managerPrivateKeyPem
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from(atob(pemBase64), (character) => character.charCodeAt(0)),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
  const wrappedKeys = envelope.version === 2
    ? envelope.wraps.map((wrap) => wrap.wrappedKey)
    : [envelope.wrappedKey];
  let rawKey;
  let lastError;
  for (const wrappedKey of wrappedKeys) {
    try {
      rawKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64Url(wrappedKey));
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!rawKey) throw lastError ?? new Error('No session key wrap could be decrypted.');
  const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(envelope.iv) },
    aesKey,
    fromBase64Url(envelope.ciphertext),
  );
  const bytes = new Uint8Array(plaintext);
  if (bytes.byteLength !== 64 * 1024) throw new Error('Invalid session payload size.');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (length < 2 || length > bytes.byteLength - 4) throw new Error('Invalid session payload length.');
  return JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
}

/**
 * #33 opt-in path: decrypt the stored manager key with this device's
 * non-exportable key, fetch the new session's opaque envelope, decrypt it
 * locally, and count out-of-range readings against the stored limits.
 * Returns null on any failure or when the device is not enrolled, so the
 * notice falls back to the server's generic arrival text and no count is
 * ever invented.
 */
async function backgroundOutOfRangeCount(message) {
  const counter = globalThis.TempLogPushAlert;
  if (!counter || typeof message.sessionId !== 'string') return null;
  const subscription = await self.registration.pushManager.getSubscription();
  if (!subscription) return null;

  const db = await openDb('templog-push-background', 1, 'keys');
  let record;
  let deviceKeyRow;
  try {
    record = await idbGet(db, 'keys', 'record');
    deviceKeyRow = await idbGet(db, 'keys', 'device-key');
  } finally {
    db.close();
  }
  if (!record?.ciphertext || !record?.iv || !deviceKeyRow?.key || deviceKeyRow.key.extractable) return null;

  const managerKeyBytes = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(record.iv) },
    deviceKeyRow.key,
    fromBase64Url(record.ciphertext),
  );
  const managerPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(managerKeyBytes)))}\n-----END PRIVATE KEY-----`;

  const response = await fetch('/api/push/background-bundle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: subscription.endpoint, sessionId: message.sessionId }),
  });
  if (!response.ok) return null;
  const { envelope } = await response.json();
  if (!envelope?.ciphertext || !envelope?.iv) return null;

  const payload = await decryptSessionPayload(envelope, managerPem);
  const result = counter.countOutOfRange(payload, record.limits);
  return result ? result.count : null;
}

/** Legacy #5 closed-app proof path for `event: 'test'` pushes. */
async function proofBody() {
  const subscription = await self.registration.pushManager.getSubscription();
  if (!subscription) return 'Background proof could not find this device subscription.';
  const response = await fetch('/api/push/sample', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  });
  if (!response.ok) throw new Error('Encrypted sample fetch failed');
  const { ciphertext } = await response.json();
  const keyDb = await new Promise((resolve, reject) => {
    const request = indexedDB.open('templog-push-proof', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const pair = await new Promise((resolve, reject) => {
    const request = keyDb.transaction('keys').objectStore('keys').get('proof-key');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  keyDb.close();
  if (!pair?.privateKey || pair.privateKey.extractable) throw new Error('Non-exportable proof key is unavailable');
  const encrypted = fromBase64Url(ciphertext);
  const plaintext = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, pair.privateKey, encrypted);
  const sample = JSON.parse(new TextDecoder().decode(plaintext));
  return `Background proof decrypted ${sample.sampleCount} readings.`;
}

self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { body: event.data?.text() ?? '' };
  }

  event.waitUntil((async () => {
    const serverBody = typeof message.body === 'string' ? message.body : 'A new notification is available.';
    let body = serverBody;
    let tag = 'templog-push-test';

    if (message.event === 'recording-reminder') {
      // #32: the server sends the reminder text only; never fetch or
      // decrypt anything for a reminder.
      tag = 'templog-recording-reminder';
    } else if (message.event === 'new-upload') {
      // #33: generic unless this device opted in and the background
      // check decrypted the session locally.
      tag = 'templog-new-upload';
      try {
        const count = await backgroundOutOfRangeCount(message);
        const counter = globalThis.TempLogPushAlert;
        body = counter ? counter.formatNewUploadBody(count) : serverBody;
      } catch {
        body = serverBody;
      }
    } else {
      try {
        body = await proofBody();
      } catch {
        body = 'Background decryption proof failed; open TempLog to check the subscription and key.';
      }
    }

    await self.registration.showNotification(typeof message.title === 'string' ? message.title : 'TempLog', {
      body,
      icon: '/icons/templog.svg',
      badge: '/icons/templog.svg',
      tag,
      data: { url: typeof message.url === 'string' && message.url.startsWith('/') ? message.url : '/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url ?? '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((client) => 'focus' in client);
      return existing ? existing.focus() : self.clients.openWindow(target);
    }),
  );
});
