import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPassphraseEnvelope,
  pemFromBytes,
  unlockWithPassphrase,
} from './admin-key-crypto';
import {
  BiometricUnlockError,
  createBiometricUnlock,
  type BiometricAuthenticator,
  type BiometricDeviceStorage,
  type BiometricEnrollment,
} from './biometric-unlock';

const PASSPHRASE = 'correct horse battery staple';

function notAllowedError(): Error {
  const error = new Error('The operation was cancelled.');
  error.name = 'NotAllowedError';
  return error;
}

/** In-memory fake implementing the same interface as the WebAuthn adapter. */
class FakeAuthenticator implements BiometricAuthenticator {
  supported = true;
  prfEnabled = false;
  cancelNextAssertion = false;
  cancelCreate = false;
  creations = 0;
  assertions = 0;
  secret: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(32));

  async isSupported(): Promise<boolean> {
    return this.supported;
  }

  async createCredential(): Promise<{ credentialId: string }> {
    this.creations += 1;
    if (this.cancelCreate) throw notAllowedError();
    return { credentialId: 'credential-1' };
  }

  async assertCredential(input: {
    credentialId: string;
    prfSalt?: Uint8Array<ArrayBuffer>;
  }): Promise<{ credentialId: string; prfOutput?: Uint8Array<ArrayBuffer> }> {
    this.assertions += 1;
    if (this.cancelNextAssertion) {
      this.cancelNextAssertion = false;
      throw notAllowedError();
    }
    if (input.prfSalt && this.prfEnabled) {
      // Simulate PRF: a stable per-credential secret bound to the eval salt.
      const combined = new Uint8Array(this.secret.length + input.prfSalt.length);
      combined.set(this.secret);
      combined.set(input.prfSalt, this.secret.length);
      const digest = await crypto.subtle.digest('SHA-256', combined);
      return { credentialId: input.credentialId, prfOutput: new Uint8Array(digest) };
    }
    return { credentialId: input.credentialId };
  }
}

class MemoryStorage implements BiometricDeviceStorage {
  enrollment: BiometricEnrollment | undefined;
  deviceKey: CryptoKey | undefined;

  async getEnrollment(): Promise<BiometricEnrollment | undefined> {
    return this.enrollment;
  }
  async putEnrollment(enrollment: BiometricEnrollment): Promise<void> {
    this.enrollment = enrollment;
  }
  async clearEnrollment(): Promise<void> {
    this.enrollment = undefined;
  }
  async getDeviceKey(): Promise<CryptoKey | undefined> {
    return this.deviceKey;
  }
  async putDeviceKey(key: CryptoKey): Promise<void> {
    this.deviceKey = key;
  }
  async clearDeviceKey(): Promise<void> {
    this.deviceKey = undefined;
  }
}

function fixturePrivateKeyPem(): string {
  return pemFromBytes(crypto.getRandomValues(new Uint8Array(64)), 'PRIVATE KEY');
}

function setup() {
  const authenticator = new FakeAuthenticator();
  const storage = new MemoryStorage();
  const biometric = createBiometricUnlock({ authenticator, storage });
  return { authenticator, storage, biometric };
}

function hasKind(kind: BiometricUnlockError['kind']) {
  return (error: unknown) => error instanceof BiometricUnlockError && error.kind === kind;
}

test('unsupported device is passphrase-only and never blocked', async () => {
  const { authenticator, storage, biometric } = setup();
  authenticator.supported = false;
  const pem = fixturePrivateKeyPem();
  const envelope = await createPassphraseEnvelope(pem, PASSPHRASE);

  assert.deepEqual(await biometric.getState(), { kind: 'unsupported' });
  await assert.rejects(biometric.enroll(pem), hasKind('unsupported'));
  await assert.rejects(biometric.unlock(), hasKind('unsupported'));
  assert.equal(storage.enrollment, undefined);

  // The passphrase path is untouched on unsupported devices.
  assert.equal(await unlockWithPassphrase(envelope, PASSPHRASE), pem);
});

test('supported device starts not enrolled and unlock asks for the passphrase fallback', async () => {
  const { biometric } = setup();
  assert.deepEqual(await biometric.getState(), { kind: 'supported-not-enrolled' });
  await assert.rejects(biometric.unlock(), hasKind('not-enrolled'));
});

test('assertion enrollment opts in per device and unlocks the same private key', async () => {
  const { authenticator, storage, biometric } = setup();
  const pem = fixturePrivateKeyPem();

  const enrollment = await biometric.enroll(pem, { publicKeyFingerprint: 'ABCD 1234' });
  assert.equal(authenticator.creations, 1);
  assert.equal(enrollment.mode, 'assertion');
  assert.equal(enrollment.salt, null);
  assert.equal(enrollment.publicKeyFingerprint, 'ABCD 1234');
  // Only ciphertext is stored locally; the device key is non-exportable.
  assert.ok(!JSON.stringify(enrollment).includes(pem.replace(/-----[^-]+-----|\s/g, '')));
  assert.ok(storage.deviceKey);
  assert.equal(storage.deviceKey?.extractable, false);

  const state = await biometric.getState();
  assert.equal(state.kind, 'enrolled');
  assert.equal(await biometric.unlock(), pem);
});

test('PRF enrollment encrypts under the authenticator secret and unlocks with it', async () => {
  const { authenticator, storage, biometric } = setup();
  authenticator.prfEnabled = true;
  const pem = fixturePrivateKeyPem();

  const enrollment = await biometric.enroll(pem);
  assert.equal(enrollment.mode, 'prf');
  assert.ok(enrollment.salt);
  assert.equal(storage.deviceKey, undefined);
  assert.equal(await biometric.unlock(), pem);

  // A different credential secret cannot decrypt the PRF envelope.
  const originalSecret = authenticator.secret;
  authenticator.secret = crypto.getRandomValues(new Uint8Array(32));
  await assert.rejects(biometric.unlock(), hasKind('failed'));
  authenticator.secret = originalSecret;
  assert.equal(await biometric.unlock(), pem);
});

test('cancelled biometric unlock falls back to the passphrase for the same key', async () => {
  const { authenticator, biometric } = setup();
  const pem = fixturePrivateKeyPem();
  const envelope = await createPassphraseEnvelope(pem, PASSPHRASE);
  await biometric.enroll(pem);

  authenticator.cancelNextAssertion = true;
  await assert.rejects(biometric.unlock(), hasKind('cancelled'));
  assert.equal(await unlockWithPassphrase(envelope, PASSPHRASE), pem);
});

test('disabling biometric unlock wipes the enrollment and device key (revocation hook)', async () => {
  const { storage, biometric } = setup();
  const pem = fixturePrivateKeyPem();
  await biometric.enroll(pem);
  assert.equal((await biometric.getState()).kind, 'enrolled');

  await biometric.disableOnThisDevice();
  assert.deepEqual(await biometric.getState(), { kind: 'supported-not-enrolled' });
  assert.equal(storage.enrollment, undefined);
  assert.equal(storage.deviceKey, undefined);
  await assert.rejects(biometric.unlock(), hasKind('not-enrolled'));

  // Idempotent, and the device can opt in again afterwards.
  await biometric.disableOnThisDevice();
  await biometric.enroll(pem);
  assert.equal(await biometric.unlock(), pem);
});

test('enrollment requires a valid unlocked private key and stores nothing otherwise', async () => {
  const { authenticator, storage, biometric } = setup();
  await assert.rejects(biometric.enroll('!!! not a pem !!!'), hasKind('failed'));
  assert.equal(authenticator.creations, 0);
  assert.equal(storage.enrollment, undefined);
  assert.deepEqual(await biometric.getState(), { kind: 'supported-not-enrolled' });
});

test('cancelling enrollment aborts without storing an enrollment', async () => {
  const { authenticator, storage, biometric } = setup();
  authenticator.prfEnabled = true;
  authenticator.cancelNextAssertion = true;
  await assert.rejects(biometric.enroll(fixturePrivateKeyPem()), hasKind('cancelled'));
  assert.equal(storage.enrollment, undefined);
  assert.deepEqual(await biometric.getState(), { kind: 'supported-not-enrolled' });
});

test('tampered biometric ciphertext fails closed', async () => {
  const { storage, biometric } = setup();
  await biometric.enroll(fixturePrivateKeyPem());
  const enrollment = storage.enrollment!;
  const replacement = enrollment.ciphertext.startsWith('A') ? 'B' : 'A';
  storage.enrollment = { ...enrollment, ciphertext: replacement + enrollment.ciphertext.slice(1) };
  await assert.rejects(biometric.unlock(), hasKind('failed'));
});
