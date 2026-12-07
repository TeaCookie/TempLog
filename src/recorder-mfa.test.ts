import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRecorderMfaEnrollment, type RecorderMfaSession } from './recorder-mfa.js';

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
