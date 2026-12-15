import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  createPasswordResetService,
  PASSWORD_RESET_CONFIRMATION_MESSAGE,
  PASSWORD_RESET_LINK_GUIDANCE_MESSAGE,
  PASSWORD_RESET_SENT_FAILURE_MESSAGE,
  PASSWORD_RESET_WEAK_PASSWORD_MESSAGE,
  parsePasswordResetLink,
  passwordResetRedirectUrl,
  PasswordResetLinkError,
  PasswordResetRequestError,
  type PasswordResetAdapter,
} from './password-reset.js';
import { createPassphraseEnvelope, privateKeyBytesFromPem, unlockWithPassphrase } from './readings/admin-key-crypto.js';
import { unwrapSessionKey, wrapSessionKey } from './readings/session-crypto.js';

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

type FakeAccount = {
  email: string;
  password: string;
  role: 'manager' | 'recorder';
  mfaEnrolled: boolean;
  disabled?: boolean;
};

// Models the Firebase email/password account store behind the reset seam:
// sendPasswordResetEmail issues a single-use code (and reveals existence
// via auth/user-not-found, which the service must swallow), verify and
// confirm enforce expiry and single use, confirm changes only the login
// password. SMS MFA enrollment lives on the account and is never touched.
function createFakeProvider(accounts: FakeAccount[], options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const codes = new Map<string, { email: string; expiresAt: number; used: boolean }>();
  const calls: string[] = [];
  let sendFailure: string | undefined;
  let codeSequence = 0;

  const adapter: PasswordResetAdapter = {
    async sendPasswordResetEmail(email, redirectUrl) {
      calls.push(`send:${email}:${redirectUrl}`);
      if (sendFailure) throw codedError(sendFailure);
      const account = accounts.find((a) => a.email === email);
      if (!account) throw codedError('auth/user-not-found');
      if (account.disabled) throw codedError('auth/user-disabled');
      codeSequence += 1;
      codes.set(`code-${codeSequence}`, { email, expiresAt: now() + 60 * 60 * 1000, used: false });
    },
    async verifyPasswordResetCode(oobCode) {
      calls.push(`verify:${oobCode}`);
      const record = codes.get(oobCode);
      if (!record || record.used) throw codedError('auth/invalid-action-code');
      if (record.expiresAt <= now()) throw codedError('auth/expired-action-code');
      return record.email;
    },
    async confirmPasswordReset(oobCode, newPassword) {
      calls.push(`confirm:${oobCode}`);
      const record = codes.get(oobCode);
      if (!record || record.used) throw codedError('auth/invalid-action-code');
      if (record.expiresAt <= now()) throw codedError('auth/expired-action-code');
      if (newPassword.length < 6) throw codedError('auth/weak-password');
      const account = accounts.find((a) => a.email === record.email)!;
      account.password = newPassword;
      record.used = true;
    },
  };

  return {
    adapter,
    calls,
    codes,
    failNextSend(code: string) { sendFailure = code; },
    latestCode() { return `code-${codeSequence}`; },
    signIn(email: string, password: string) {
      const account = accounts.find((a) => a.email === email);
      if (!account || account.password !== password) throw codedError('auth/invalid-credential');
      return { email: account.email, role: account.role, requiresSmsSecondFactor: account.mfaEnrolled };
    },
  };
}

function createService(provider: ReturnType<typeof createFakeProvider>) {
  return createPasswordResetService(provider.adapter, { redirectUrl: 'https://templog.example.test' });
}

for (const role of ['manager', 'recorder'] as const) {
  test(`${role} can request a reset and sign in with the new password while SMS MFA still applies (#122)`, async () => {
    const account: FakeAccount = {
      email: `${role}@example.test`,
      password: 'old-login-password',
      role,
      mfaEnrolled: true,
    };
    const provider = createFakeProvider([account]);
    const service = createService(provider);

    const result = await service.requestPasswordReset(`  ${role.toUpperCase()}@Example.Test  `);
    assert.deepEqual(result, { message: PASSWORD_RESET_CONFIRMATION_MESSAGE });
    assert.deepEqual(provider.calls, [`send:${role}@example.test:https://templog.example.test`]);

    const code = provider.latestCode();
    assert.deepEqual(await service.verifyResetLink(code), { email: `${role}@example.test` });
    await service.completePasswordReset(code, 'new-login-password');

    assert.throws(() => provider.signIn(account.email, 'old-login-password'), /auth\/invalid-credential/);
    const signedIn = provider.signIn(account.email, 'new-login-password');
    assert.equal(signedIn.role, role);
    // The reset changed only the login password: SMS MFA is still required.
    assert.equal(signedIn.requiresSmsSecondFactor, true);
    assert.equal(account.mfaEnrolled, true);
  });
}

test('unknown and disabled emails get the identical non-enumerating confirmation (#122)', async () => {
  const provider = createFakeProvider([
    { email: 'manager@example.test', password: 'old-password', role: 'manager', mfaEnrolled: true },
    { email: 'disabled@example.test', password: 'old-password', role: 'recorder', mfaEnrolled: true, disabled: true },
  ]);
  const service = createService(provider);

  const known = await service.requestPasswordReset('manager@example.test');
  const unknown = await service.requestPasswordReset('nobody@example.test');
  const disabled = await service.requestPasswordReset('disabled@example.test');

  assert.equal(unknown.message, known.message);
  assert.equal(disabled.message, known.message);
  assert.equal(unknown.message, PASSWORD_RESET_CONFIRMATION_MESSAGE);
  // Only the known account received a reset code.
  assert.equal(provider.codes.size, 1);
});

test('malformed emails are rejected without contacting the provider', async () => {
  const provider = createFakeProvider([]);
  const service = createService(provider);
  await assert.rejects(service.requestPasswordReset('not-an-email'), PasswordResetRequestError);
  await assert.rejects(service.requestPasswordReset('   '), PasswordResetRequestError);
  assert.deepEqual(provider.calls, []);
});

test('provider-wide send failures show a generic message, never provider details', async () => {
  const provider = createFakeProvider([
    { email: 'manager@example.test', password: 'old-password', role: 'manager', mfaEnrolled: true },
  ]);
  provider.failNextSend('auth/too-many-requests');
  const service = createService(provider);
  await assert.rejects(service.requestPasswordReset('manager@example.test'), (error: unknown) => {
    assert.ok(error instanceof PasswordResetRequestError);
    assert.equal(error.message, PASSWORD_RESET_SENT_FAILURE_MESSAGE);
    assert.ok(!error.message.includes('too-many-requests'));
    return true;
  });
});

test('expired reset links show guidance and cannot be used (#122)', async () => {
  let now = Date.parse('2026-12-14T00:00:00Z');
  const account: FakeAccount = { email: 'recorder@example.test', password: 'old-password', role: 'recorder', mfaEnrolled: true };
  const provider = createFakeProvider([account], { now: () => now });
  const service = createService(provider);

  await service.requestPasswordReset(account.email);
  const code = provider.latestCode();
  now += 61 * 60 * 1000;

  await assert.rejects(service.verifyResetLink(code), (error: unknown) => {
    assert.ok(error instanceof PasswordResetLinkError);
    assert.equal(error.message, PASSWORD_RESET_LINK_GUIDANCE_MESSAGE);
    return true;
  });
  await assert.rejects(service.completePasswordReset(code, 'new-password'), PasswordResetLinkError);
  assert.throws(() => provider.signIn(account.email, 'new-password'), /auth\/invalid-credential/);
  assert.equal(provider.signIn(account.email, 'old-password').role, 'recorder');
});

test('invalid and already-used reset links show guidance (#122)', async () => {
  const account: FakeAccount = { email: 'manager@example.test', password: 'old-password', role: 'manager', mfaEnrolled: true };
  const provider = createFakeProvider([account]);
  const service = createService(provider);

  await assert.rejects(service.verifyResetLink('no-such-code'), (error: unknown) => {
    assert.ok(error instanceof PasswordResetLinkError);
    assert.equal((error as PasswordResetLinkError).code, 'auth/invalid-action-code');
    assert.equal((error as Error).message, PASSWORD_RESET_LINK_GUIDANCE_MESSAGE);
    return true;
  });
  await assert.rejects(service.verifyResetLink('  '), PasswordResetLinkError);

  await service.requestPasswordReset(account.email);
  const code = provider.latestCode();
  await service.completePasswordReset(code, 'new-password');
  // The same link cannot be verified or reused after a successful reset.
  await assert.rejects(service.verifyResetLink(code), PasswordResetLinkError);
  await assert.rejects(service.completePasswordReset(code, 'another-password'), PasswordResetLinkError);
  assert.equal(provider.signIn(account.email, 'new-password').role, 'manager');
});

test('a weak new password is rejected without consuming the reset link', async () => {
  const account: FakeAccount = { email: 'recorder@example.test', password: 'old-password', role: 'recorder', mfaEnrolled: true };
  const provider = createFakeProvider([account]);
  const service = createService(provider);

  await service.requestPasswordReset(account.email);
  const code = provider.latestCode();
  await assert.rejects(service.completePasswordReset(code, '123'), (error: unknown) => {
    assert.ok(error instanceof PasswordResetRequestError);
    assert.equal(error.message, PASSWORD_RESET_WEAK_PASSWORD_MESSAGE);
    return true;
  });
  await service.completePasswordReset(code, 'a-stronger-password');
  assert.equal(provider.signIn(account.email, 'a-stronger-password').role, 'recorder');
});

test('a login password reset leaves manager crypto identity and envelopes unchanged (#122)', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const passphraseEnvelope = await createPassphraseEnvelope(privateKey, 'crypto-passphrase');
  const sessionKey = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const wrappedSessionKey = await wrapSessionKey(sessionKey, publicKey);
  const managerIdentity = {
    managerIdentityId: 'manager-identity-1',
    isOwner: true,
    passphraseEnvelope,
    sessionKeyEnvelopes: [{ sessionId: 'session-1', wrappedKey: wrappedSessionKey }],
  };
  const snapshot = JSON.parse(JSON.stringify(managerIdentity)) as typeof managerIdentity;

  const account: FakeAccount = { email: 'manager@example.test', password: 'old-password', role: 'manager', mfaEnrolled: true };
  const provider = createFakeProvider([account]);
  const service = createService(provider);

  await service.requestPasswordReset(account.email);
  await service.completePasswordReset(provider.latestCode(), 'new-password');

  // Cryptographic identity, owner status, passphrase envelope, and the
  // session-key wrap are byte-for-byte unchanged, and still unlock.
  assert.deepEqual(managerIdentity, snapshot);
  assert.deepEqual(
    privateKeyBytesFromPem(await unlockWithPassphrase(managerIdentity.passphraseEnvelope, 'crypto-passphrase')),
    privateKeyBytesFromPem(privateKey),
  );
  assert.deepEqual(
    await unwrapSessionKey(managerIdentity.sessionKeyEnvelopes[0].wrappedKey, privateKey),
    sessionKey,
  );
  // The provider only ever saw login-password calls: send, confirm.
  assert.deepEqual(provider.calls.map((call) => call.split(':')[0]), ['send', 'confirm']);
});

test('reset link parsing accepts only resetPassword links with a code', () => {
  assert.deepEqual(parsePasswordResetLink('?mode=resetPassword&oobCode=abc123&apiKey=x&lang=en'), { oobCode: 'abc123' });
  assert.deepEqual(parsePasswordResetLink('mode=resetPassword&oobCode=abc123'), { oobCode: 'abc123' });
  assert.equal(parsePasswordResetLink('?mode=verifyEmail&oobCode=abc123'), null);
  assert.equal(parsePasswordResetLink('?mode=resetPassword'), null);
  assert.equal(parsePasswordResetLink('?mode=resetPassword&oobCode=%20%20'), null);
  assert.equal(parsePasswordResetLink(''), null);
  assert.equal(parsePasswordResetLink('?foo=bar'), null);
});

test('redirect URL is the validated app origin', () => {
  assert.equal(passwordResetRedirectUrl('https://templog.example.test/'), 'https://templog.example.test');
  assert.equal(passwordResetRedirectUrl('http://localhost:5173/some/path?x=1'), 'http://localhost:5173');
  assert.throws(() => passwordResetRedirectUrl('javascript:alert(1)'), PasswordResetRequestError);
});
