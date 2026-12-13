import React from 'react';
import { getApiToken } from '../auth';

type InstallPrompt = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = (value + '='.repeat((4 - (value.length % 4)) % 4))
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const raw = window.atob(padded);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}

const PUSH_KEY_DB = 'templog-push-proof';
const PUSH_KEY_STORE = 'keys';

function openPushKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PUSH_KEY_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(PUSH_KEY_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getOrCreatePushKey(): Promise<CryptoKeyPair> {
  const db = await openPushKeyDb();
  try {
    const existing = await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
      const request = db.transaction(PUSH_KEY_STORE).objectStore(PUSH_KEY_STORE).get('proof-key');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, false, ['encrypt', 'decrypt']) as CryptoKeyPair;
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(PUSH_KEY_STORE, 'readwrite');
      transaction.objectStore(PUSH_KEY_STORE).put(pair, 'proof-key');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    return pair;
  } finally {
    db.close();
  }
}

function encodeBase64Url(bytes: ArrayBuffer): string {
  const array = new Uint8Array(bytes);
  let binary = '';
  array.forEach((byte) => { binary += String.fromCharCode(byte); });
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function PushProof(props: {
  heading?: string;
  showTestPush?: boolean;
  showBackgroundOptIn?: boolean;
} = {}) {
  const heading = props.heading ?? 'Install and test push';
  const showTestPush = props.showTestPush ?? true;
  const showBackgroundOptIn = props.showBackgroundOptIn ?? true;
  const [serviceWorkerReady, setServiceWorkerReady] = React.useState(false);
  const [subscription, setSubscription] = React.useState<PushSubscription | null>(null);
  const [backgroundOptIn, setBackgroundOptIn] = React.useState<boolean | null>(null);
  const [testToken, setTestToken] = React.useState('');
  const [status, setStatus] = React.useState('Preparing the installable app…');
  const [installPrompt, setInstallPrompt] = React.useState<InstallPrompt | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    const onInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPrompt);
    };
    window.addEventListener('beforeinstallprompt', onInstallPrompt);

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setStatus('This browser does not support service worker push notifications.');
      return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt);
    }
    if (!window.isSecureContext) {
      setStatus('Push requires HTTPS (localhost is allowed for development).');
      return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt);
    }

    navigator.serviceWorker.register('/service-worker.js')
      .then(async (registration) => {
        await navigator.serviceWorker.ready;
        setServiceWorkerReady(true);
        const current = await registration.pushManager.getSubscription();
        setSubscription(current);
        if (current && showBackgroundOptIn) void loadBackgroundOptIn(current.endpoint);
        setStatus('App ready. Install it, then enable notifications on this device.');
      })
      .catch(() => setStatus('Could not register the service worker. Check the HTTPS deployment.'));

    return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt);
  }, []);

  async function authorizedFetch(path: string, init?: RequestInit): Promise<Response> {
    const token = await getApiToken();
    if (!token) throw new Error('Your sign-in has expired.');
    return fetch(path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
  }

  async function loadBackgroundOptIn(endpoint: string) {
    try {
      const response = await authorizedFetch('/api/push/subscriptions');
      if (!response.ok) return;
      const result = await response.json() as { subscriptions?: Array<{ endpoint: string; backgroundOptIn: boolean }> };
      const own = result.subscriptions?.find(entry => entry.endpoint === endpoint);
      if (own) setBackgroundOptIn(own.backgroundOptIn);
    } catch {
      // The toggle stays unknown until the next load; notices stay generic.
    }
  }

  async function toggleBackgroundOptIn() {
    if (!subscription) return;
    const next = !(backgroundOptIn ?? false);
    setBusy(true);
    try {
      const response = await authorizedFetch('/api/push/subscriptions/background-opt-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: subscription.endpoint, optIn: next }),
      });
      const result: { error?: string } = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Could not save the background opt-in.');
      setBackgroundOptIn(next);
      setStatus(next
        ? 'Background out-of-range alerts are on for this device. Keep the background decryption enrolment active in the admin key section while unlocked.'
        : 'Background out-of-range alerts are off for this device. New-upload notices will only say a session arrived.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save the background opt-in.');
    } finally {
      setBusy(false);
    }
  }

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    setStatus(choice.outcome === 'accepted' ? 'App installed.' : 'Install prompt dismissed.');
    setInstallPrompt(null);
  }

  async function enablePush() {
    setBusy(true);
    setStatus('');
    try {
      if (!serviceWorkerReady) throw new Error('The service worker is not ready yet.');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Notification permission was not granted.');

      const keyResponse = await fetch('/api/push/public-key');
      const keyResult: { publicKey?: string; error?: string } = await keyResponse.json();
      if (!keyResponse.ok || !keyResult.publicKey) {
        throw new Error(keyResult.error ?? 'The server has no VAPID public key configured.');
      }

      const registration = await navigator.serviceWorker.ready;
      const current = await registration.pushManager.getSubscription();
      const next = current ?? await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeBase64Url(keyResult.publicKey),
      });
      const keyPair = await getOrCreatePushKey();
      const publicKey = encodeBase64Url(await crypto.subtle.exportKey('spki', keyPair.publicKey));
      const saveResponse = await authorizedFetch('/api/push/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...next.toJSON(), proofPublicKey: publicKey }),
      });
      const saveResult: { error?: string } = await saveResponse.json();
      if (!saveResponse.ok) throw new Error(saveResult.error ?? 'Could not save this device subscription.');

      setSubscription(next);
      if (showBackgroundOptIn) void loadBackgroundOptIn(next.endpoint);
      setStatus(showTestPush
        ? 'This device is subscribed. Send a test push, then close the app to check delivery.'
        : 'This device is subscribed for recording reminders.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not enable push notifications.');
    } finally {
      setBusy(false);
    }
  }

  async function sendTestPush() {
    setBusy(true);
    setStatus('Sending test notification…');
    try {
      const response = await fetch('/api/push/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Push-Test-Token': testToken,
        },
        body: JSON.stringify({ title: 'TempLog push test', body: 'If this appears with TempLog closed, push is working.' }),
      });
      const result: { sent?: number; error?: string } = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Could not send the test notification.');
      setStatus(`Push service accepted ${result.sent ?? 0} notification(s). Close the app and wait for delivery.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not send the test notification.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="push-proof" aria-labelledby="push-proof-title">
      <h2 id="push-proof-title">{heading}</h2>
      {installPrompt ? (
        <button type="button" onClick={installApp}>Install TempLog</button>
      ) : (
        <p className="push-help">On iPhone, open this page in Safari, tap Share, then Add to Home Screen. On Android, use the browser menu to install the app.</p>
      )}
      <button type="button" onClick={enablePush} disabled={busy || !serviceWorkerReady}>
        {subscription ? 'Refresh this device subscription' : 'Enable notifications'}
      </button>
      {!showTestPush && (
        <p className="push-help">On the day you are the assigned recorder, this device gets a reminder each hour and one follow-up 15 minutes later, until you sign out.</p>
      )}
      {showBackgroundOptIn && subscription && (
        <>
          <button type="button" onClick={toggleBackgroundOptIn} disabled={busy}>
            {backgroundOptIn ? 'Turn off background out-of-range alerts' : 'Turn on background out-of-range alerts'}
          </button>
          <p className="push-help">Trusted devices only. Notices say how many readings are out of range only when this is on and background decryption is enrolled below while the admin key is unlocked. Otherwise a new-upload notice only says a session arrived.</p>
        </>
      )}
      {showTestPush && (
        <>
          <label>
            Push test token
            <input
              type="password"
              autoComplete="off"
              value={testToken}
              onChange={(event) => setTestToken(event.target.value)}
              placeholder="Set PUSH_TEST_TOKEN on the API"
            />
          </label>
          <button type="button" onClick={sendTestPush} disabled={busy || !subscription || !testToken}>
            Send test notification
          </button>
        </>
      )}
      <p className="push-status" aria-live="polite">{status}</p>
    </section>
  );
}
