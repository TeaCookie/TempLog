import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EmailVerificationRequiredError,
  SmsEnrollmentError,
  clearSmsEnrollmentIntent,
  createRecorderMfaEnrollment,
  createSmsMfaEnrollment,
  isEnrollmentSessionEnded,
  loadSmsEnrollmentIntent,
  saveSmsEnrollmentIntent,
  type RecorderMfaSession,
} from './recorder-mfa.js';

function createSession() {
  const calls: string[] = [];
  let emailVerified = false;
  const session: RecorderMfaSession = {
    async isEmailVerified() { calls.push('check-email'); return emailVerified; },
    async sendEmailVerification() { calls.push('send-email-verification'); },
    async sendSmsCode(phoneNumber) { calls.push(`send-sms:${phoneNumber}`); return 'verification-id'; },
    async enrollSmsCode(verificationId, code) { calls.push(`enroll:${verificationId}:${code}`); },
    async close() { calls.push('close'); },
  };
  return { session, calls, verifyEmail() { emailVerified = true; } };
}

test('recorder enrollment requires email verification before sending the SMS factor', async () => {
  const fake = createSession();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword(email, password) {
      fake.calls.push(`email-password:${email}:${password}`);
      return fake.session;
    },
  });

  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'email-verification-required');
  assert.deepEqual(fake.calls, ['email-password:recorder@example.test:password', 'check-email', 'send-email-verification']);

  // #134: continuing before verifying is a distinct typed state and must NOT
  // blindly re-send the verification email (the old masking loop).
  await assert.rejects(
    enrollment.sendSms('+14155550123'),
    (error: unknown) => error instanceof EmailVerificationRequiredError,
  );
  assert.deepEqual(fake.calls.slice(-1), ['check-email']);
  fake.verifyEmail();
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  assert.deepEqual(fake.calls.slice(-2), ['check-email', 'send-sms:+14155550123']);
});

test('email verification resend is an explicit action, not a side effect of continuing (#134)', async () => {
  const fake = createSession();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'email-verification-required');
  assert.equal(await enrollment.resendEmailVerification(), false);
  assert.equal(await enrollment.checkEmailVerified(), false);
  fake.verifyEmail();
  assert.equal(await enrollment.checkEmailVerified(), true);
  assert.equal(await enrollment.resendEmailVerification(), true);
  assert.deepEqual(fake.calls, [
    'check-email', 'send-email-verification',
    'check-email', 'send-email-verification',
    'check-email',
    'check-email',
    'check-email',
  ]);
});

test('already-enrolled accounts resume idempotently instead of re-enrolling (#134)', async () => {
  const calls: string[] = [];
  const session: RecorderMfaSession = {
    async isEmailVerified() { calls.push('check-email'); return true; },
    async sendEmailVerification() { calls.push('send-email-verification'); },
    async sendSmsCode() { calls.push('send-sms'); return 'verification-id'; },
    async enrollSmsCode() { calls.push('enroll'); },
    async close() { calls.push('close'); },
    async enrolledPhoneNumbers() { calls.push('enrolled-numbers'); return ['+14155550123']; },
  };
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword() { return session; },
  });
  assert.equal(await enrollment.begin('manager@example.test', 'password'), 'already-enrolled');
  // No SMS challenge or enrollment attempt for an already-enrolled phone.
  assert.deepEqual(calls, ['enrolled-numbers', 'close']);
  assert.equal(enrollment.hasActiveSession(), false);
});

test('primary-session enrollment adapters remain reusable after completion (#139)', async () => {
  // The #139 primary adapter wraps the already-signed-in primary session
  // and its close() is a no-op, unlike the secondary-app adapter whose
  // close signs out and deletes the throwaway app. The shared state
  // machine still calls close() on completion; the contract this pins
  // is that the underlying session survives it and can enroll again
  // (the session that completes enrollment becomes the signed-in one).
  const fake = createSession();
  fake.verifyEmail();
  let closeCalls = 0;
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email) {
      // Primary adapter ignores the password and requires the existing
      // session to belong to this email (see auth.ts).
      assert.equal(email, 'manager@example.test');
      return {
        ...fake.session,
        async close() { closeCalls += 1; },
      };
    },
  });
  assert.equal(await enrollment.begin('manager@example.test', ''), 'phone-required');
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('123456');
  assert.equal(enrollment.hasActiveSession(), false);
  assert.equal(await enrollment.begin('manager@example.test', ''), 'phone-required');
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('654321');
  assert.deepEqual(fake.calls, [
    'check-email', 'check-email', 'send-sms:+14155550123', 'enroll:verification-id:123456',
    'check-email', 'check-email', 'send-sms:+14155550123', 'enroll:verification-id:654321',
  ]);
  assert.equal(closeCalls, 2);
});

test('provider error codes surface instead of a generic verification message (#134)', async () => {
  const quotaError = Object.assign(new Error('Quota exceeded for quota metric'), { code: 'auth/quota-exceeded' });
  const session: RecorderMfaSession = {
    async isEmailVerified() { return true; },
    async sendEmailVerification() {},
    async sendSmsCode() { throw quotaError; },
    async enrollSmsCode() {},
    async close() {},
  };
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword() { return session; },
  });
  assert.equal(await enrollment.begin('manager@example.test', 'password'), 'phone-required');
  await assert.rejects(
    enrollment.sendSms('+14155550123'),
    (error: unknown) => error instanceof SmsEnrollmentError
      && error.code === 'auth/quota-exceeded'
      && /auth\/quota-exceeded/.test(error.message),
  );
  // The session survives a failed challenge send so the step can be retried.
  assert.equal(enrollment.hasActiveSession(), true);
});

test('returning by state: a fresh instance after email verification goes straight to the phone step, with no second verification email', async () => {
  // The user may leave at the email step and come back on any
  // device/tab; `begin` renders the next step from account state.
  // The phone number is asked for only at that point (#149).
  const fake = createSession();
  const adapter = { async signInWithEmailAndPassword() { return fake.session; } };
  const first = createRecorderMfaEnrollment(adapter);
  assert.equal(await first.begin('recorder@example.test', 'password'), 'email-verification-required');
  fake.verifyEmail();
  const returning = createRecorderMfaEnrollment(adapter);
  assert.equal(await returning.begin('recorder@example.test', 'password'), 'phone-required');
  assert.equal(await returning.sendSms('+14155550123'), 'sms-sent');
  assert.deepEqual(fake.calls, [
    'check-email', 'send-email-verification',
    'check-email',
    'check-email', 'send-sms:+14155550123',
  ]);
});

test('isEnrollmentSessionEnded only matches the ended-session error (UI recovery signal)', async () => {
  const fake = createSession();
  const fresh = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  await assert.rejects(
    fresh.sendSms('+14155550123'),
    (error: unknown) => isEnrollmentSessionEnded(error),
  );
  assert.equal(isEnrollmentSessionEnded(new EmailVerificationRequiredError('a@b.test')), false);
  assert.equal(isEnrollmentSessionEnded(new SmsEnrollmentError('Quota exceeded (auth/quota-exceeded)', { code: 'auth/quota-exceeded' })), false);
  assert.equal(isEnrollmentSessionEnded(new Error('session has ended')), false);
});

test('resend verification surfaces wait guidance when the provider rate-limits the send', async () => {
  const quotaError = Object.assign(new Error('Too many attempts'), { code: 'auth/too-many-requests' });
  let sends = 0;
  const session: RecorderMfaSession = {
    async isEmailVerified() { return false; },
    async sendEmailVerification() { sends += 1; if (sends > 1) throw quotaError; },
    async sendSmsCode() { return 'verification-id'; },
    async enrollSmsCode() {},
    async close() {},
  };
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword() { return session; },
  });
  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'email-verification-required');
  await assert.rejects(
    enrollment.resendEmailVerification(),
    (error: unknown) => error instanceof SmsEnrollmentError
      && error.code === 'auth/too-many-requests'
      && /wait/i.test(error.message),
  );
});

test('resend verification surfaces session-expired guidance when the provider rejects the token', async () => {
  const tokenError = Object.assign(new Error('The user token has expired'), { code: 'auth/invalid-user-token' });
  let sends = 0;
  const session: RecorderMfaSession = {
    async isEmailVerified() { return false; },
    async sendEmailVerification() { sends += 1; if (sends > 1) throw tokenError; },
    async sendSmsCode() { return 'verification-id'; },
    async enrollSmsCode() {},
    async close() {},
  };
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword() { return session; },
  });
  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'email-verification-required');
  await assert.rejects(
    enrollment.resendEmailVerification(),
    (error: unknown) => error instanceof SmsEnrollmentError
      && error.code === 'auth/invalid-user-token'
      && /session/i.test(error.message)
      && /again/i.test(error.message),
  );
});

test('a refreshed page (new enrollment instance) reports the ended session cleanly (#134)', async () => {
  const fake = createSession();
  fake.verifyEmail();
  const beforeRefresh = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  assert.equal(await beforeRefresh.begin('recorder@example.test', 'password'), 'phone-required');
  // A page refresh destroys the in-memory secondary-app session; the new
  // instance has none and says so instead of demanding email verification.
  const afterRefresh = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  await assert.rejects(
    afterRefresh.sendSms('+14155550123'),
    (error: unknown) => error instanceof SmsEnrollmentError && /session has ended/.test(error.message),
  );
  await assert.rejects(afterRefresh.complete('123456'), /session has ended/);
});

test('recorder enrollment only completes after the SMS code is enrolled', async () => {
  const fake = createSession();
  fake.verifyEmail();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });

  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'phone-required');
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('123456');
  assert.deepEqual(fake.calls, [
    'check-email',
    'check-email',
    'send-sms:+14155550123',
    'enroll:verification-id:123456',
    'close',
  ]);
});

test('recorder enrollment can resend an SMS code after a failed code attempt', async () => {
  const calls: string[] = [];
  let smsAttempt = 0;
  let enrollmentAttempt = 0;
  const fakeSession: RecorderMfaSession = {
    async isEmailVerified() { return true; },
    async sendEmailVerification() {},
    async sendSmsCode(phoneNumber) {
      smsAttempt += 1;
      calls.push(`send-sms-${smsAttempt}:${phoneNumber}`);
      return `verification-id-${smsAttempt}`;
    },
    async enrollSmsCode(verificationId, code) {
      calls.push(`enroll:${verificationId}:${code}`);
      enrollmentAttempt += 1;
      if (enrollmentAttempt === 1) throw new Error('The SMS code expired.');
    },
    async close() { calls.push('close'); },
  };
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fakeSession; },
  });

  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'phone-required');
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await assert.rejects(enrollment.complete('111111'), /expired/);
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('222222');

  assert.deepEqual(calls, [
    'send-sms-1:+14155550123',
    'enroll:verification-id-1:111111',
    'send-sms-2:+14155550123',
    'enroll:verification-id-2:222222',
    'close',
  ]);
});

test('enrollment normalizes national and formatted phone entries to E.164 before sending SMS (#133)', async () => {
  for (const entered of ['4155550123', '(415) 555-0123', '14155550123']) {
    const fake = createSession();
    fake.verifyEmail();
    const enrollment = createSmsMfaEnrollment({
      async signInWithEmailAndPassword() { return fake.session; },
    });
    assert.equal(await enrollment.begin('manager@example.test', 'password'), 'phone-required');
    assert.equal(await enrollment.sendSms(entered), 'sms-sent');
    assert.deepEqual(fake.calls, ['check-email', 'check-email', 'send-sms:+14155550123']);
    await enrollment.cancel();
  }
});

test('enrollment rejects an invalid phone number before any SMS is sent (#133)', async () => {
  // The number is asked for only after verification (#149), so the
  // validation seam is sendSms: begin establishes the session and
  // reports phone-required without touching a number.
  const fake = createSession();
  fake.verifyEmail();
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email, password) {
      fake.calls.push(`email-password:${email}:${password}`);
      return fake.session;
    },
  });
  assert.equal(await enrollment.begin('manager@example.test', 'password'), 'phone-required');
  await assert.rejects(
    enrollment.sendSms('5550123'),
    /Enter a 10-digit US phone number\./,
  );
  assert.deepEqual(fake.calls, ['email-password:manager@example.test:password', 'check-email']);
});

test('a resend with an invalid phone number fails before any new SMS or email (#133)', async () => {
  const fake = createSession();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  assert.equal(await enrollment.begin('recorder@example.test', 'password'), 'email-verification-required');
  await assert.rejects(enrollment.sendSms('5550123'), /Enter a 10-digit US phone number\./);
  assert.deepEqual(fake.calls, ['check-email', 'send-email-verification']);
});

test('manager enrollment uses the same generic SMS flow and completes happily', async () => {
  const fake = createSession();
  fake.verifyEmail();
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email, password) {
      fake.calls.push(`email-password:${email}:${password}`);
      return fake.session;
    },
  });
  assert.equal(await enrollment.begin('manager@example.test', 'password'), 'phone-required');
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('654321');
  assert.deepEqual(fake.calls, [
    'email-password:manager@example.test:password',
    'check-email',
    'check-email',
    'send-sms:+14155550123',
    'enroll:verification-id:654321',
    'close',
  ]);
});

test('manager enrollment failures are recoverable without recreating the account', async () => {
  const calls: string[] = [];
  let smsAttempt = 0;
  let enrollmentAttempt = 0;
  const fakeSession: RecorderMfaSession = {
    async isEmailVerified() { return true; },
    async sendEmailVerification() {},
    async sendSmsCode(phoneNumber) {
      smsAttempt += 1;
      calls.push(`send-sms-${smsAttempt}:${phoneNumber}`);
      if (smsAttempt === 1) throw new Error('challenge timed out');
      return `verification-id-${smsAttempt}`;
    },
    async enrollSmsCode(verificationId, code) {
      calls.push(`enroll:${verificationId}:${code}`);
      enrollmentAttempt += 1;
      if (enrollmentAttempt === 1) throw new Error('The SMS code expired.');
    },
    async close() { calls.push('close'); },
  };
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword() { return fakeSession; },
  });

  // Challenge send failure: the same session can retry, no new account needed.
  assert.equal(await enrollment.begin('manager@example.test', 'password'), 'phone-required');
  await assert.rejects(enrollment.sendSms('+14155550123'), /challenge timed out/);
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  // Wrong/expired code: resend and retry on the same session.
  await assert.rejects(enrollment.complete('111111'), /expired/);
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('222222');
  assert.deepEqual(calls, [
    'send-sms-1:+14155550123',
    'send-sms-2:+14155550123',
    'enroll:verification-id-2:111111',
    'send-sms-3:+14155550123',
    'enroll:verification-id-3:222222',
    'close',
  ]);
});

test('recorder enrollment can retry SMS after the challenge send fails', async () => {
  const calls: string[] = [];
  let sendAttempt = 0;
  const fakeSession: RecorderMfaSession = {
    async isEmailVerified() { return true; },
    async sendEmailVerification() {},
    async sendSmsCode(phoneNumber) {
      sendAttempt += 1;
      calls.push(`send-sms-${sendAttempt}:${phoneNumber}`);
      if (sendAttempt === 1) throw new Error('challenge timed out');
      return 'replacement-id';
    },
    async enrollSmsCode(verificationId, code) {
      calls.push(`enroll:${verificationId}:${code}`);
    },
    async close() { calls.push('close'); },
  };
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fakeSession; },
  });

  assert.equal(await enrollment.begin('recorder@example.test', 'secret-pass'), 'phone-required');
  await assert.rejects(
    enrollment.sendSms('+14155550123'),
    /challenge timed out/,
  );
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  await enrollment.complete('valid-code');

  assert.deepEqual(calls, [
    'send-sms-1:+14155550123',
    'send-sms-2:+14155550123',
    'enroll:replacement-id:valid-code',
    'close',
  ]);
});

test('enrollment intent stores only kind + email — never the phone number (#149)', () => {
  const store = new Map<string, string>();
  const original = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
  try {
    saveSmsEnrollmentIntent({ kind: 'recorder', email: 'rec@example.test' });
    const raw = [...store.values()][0];
    assert.ok(!raw.includes('phoneNumber'), 'saved intent must not persist a phone number');
    assert.deepEqual(loadSmsEnrollmentIntent(), { kind: 'recorder', email: 'rec@example.test', savedAt: loadSmsEnrollmentIntent()?.savedAt });
    // A legacy intent carrying a phone number loads without exposing it.
    store.set('templog.sms-enrollment-intent', JSON.stringify({ kind: 'recorder', email: 'rec@example.test', phoneNumber: '+14155550123', savedAt: 42 }));
    const legacy = loadSmsEnrollmentIntent();
    assert.equal(legacy?.email, 'rec@example.test');
    assert.equal((legacy as unknown as Record<string, unknown>)?.phoneNumber, undefined);
    clearSmsEnrollmentIntent();
    assert.equal(loadSmsEnrollmentIntent(), null);
  } finally {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: original });
  }
});
