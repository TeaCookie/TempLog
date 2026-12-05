const CACHE_NAME = 'templog-push-v2';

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

self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { body: event.data?.text() ?? '' };
  }

  event.waitUntil((async () => {
    let body = typeof message.body === 'string' ? message.body : 'A new notification is available.';
    try {
      const subscription = await self.registration.pushManager.getSubscription();
      if (subscription) {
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
        const binary = atob(ciphertext.replace(/-/g, '+').replace(/_/g, '/'));
        const encrypted = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        const plaintext = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, pair.privateKey, encrypted);
        const sample = JSON.parse(new TextDecoder().decode(plaintext));
        body = `Background proof decrypted ${sample.sampleCount} readings.`;
      } else {
        body = 'Background proof could not find this device subscription.';
      }
    } catch {
      body = 'Background decryption proof failed; open TempLog to check the subscription and key.';
    }
    await self.registration.showNotification(typeof message.title === 'string' ? message.title : 'TempLog', {
      body,
      icon: '/icons/templog.svg',
      badge: '/icons/templog.svg',
      tag: 'templog-push-test',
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
