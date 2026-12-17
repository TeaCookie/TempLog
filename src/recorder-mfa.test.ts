import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRecorderMfaEnrollment, createSmsMfaEnrollment, type RecorderMfaSession } from './recorder-mfa.js';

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

  assert.equal(await enrollment.begin('recorder@example.test', 'password', '+14155550123'), 'email-verification-required');
  assert.deepEqual(fake.calls, ['email-password:recorder@example.test:password', 'check-email', 'send-email-verification']);

  await assert.rejects(enrollment.sendSms('+14155550123'), /A new verification email has been sent/);
  fake.verifyEmail();
  assert.equal(await enrollment.sendSms('+14155550123'), 'sms-sent');
  assert.deepEqual(fake.calls.slice(-4), ['check-email', 'send-email-verification', 'check-email', 'send-sms:+14155550123']);
});

test('recorder enrollment only completes after the SMS code is enrolled', async () => {
  const fake = createSession();
  fake.verifyEmail();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });

  assert.equal(await enrollment.begin('recorder@example.test', 'password', '+14155550123'), 'sms-sent');
  await enrollment.complete('123456');
  assert.deepEqual(fake.calls, [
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

  assert.equal(await enrollment.begin('recorder@example.test', 'password', '+14155550123'), 'sms-sent');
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
    assert.equal(await enrollment.begin('manager@example.test', 'password', entered), 'sms-sent');
    assert.deepEqual(fake.calls, ['check-email', 'send-sms:+14155550123']);
    await enrollment.cancel();
  }
});

test('enrollment rejects an invalid phone number before sign-in or SMS (#133)', async () => {
  const fake = createSession();
  fake.verifyEmail();
  const enrollment = createSmsMfaEnrollment({
    async signInWithEmailAndPassword(email, password) {
      fake.calls.push(`email-password:${email}:${password}`);
      return fake.session;
    },
  });
  await assert.rejects(
    enrollment.begin('manager@example.test', 'password', '5550123'),
    /Enter a 10-digit US phone number\./,
  );
  assert.deepEqual(fake.calls, []);
});

test('a resend with an invalid phone number fails before any new SMS or email (#133)', async () => {
  const fake = createSession();
  const enrollment = createRecorderMfaEnrollment({
    async signInWithEmailAndPassword() { return fake.session; },
  });
  assert.equal(await enrollment.begin('recorder@example.test', 'password', '+14155550123'), 'email-verification-required');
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
  assert.equal(await enrollment.begin('manager@example.test', 'password', '+14155550123'), 'sms-sent');
  await enrollment.complete('654321');
  assert.deepEqual(fake.calls, [
    'email-password:manager@example.test:password',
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
  await assert.rejects(enrollment.begin('manager@example.test', 'password', '+14155550123'), /challenge timed out/);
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

  await assert.rejects(
    enrollment.begin('recorder@example.test', 'secret-pass', '+14155550123'),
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
