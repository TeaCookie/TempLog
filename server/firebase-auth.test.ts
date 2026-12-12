import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFirebaseAuthService, type FirebaseAdminAuth } from './auth.js';

test('Firebase recorder creation provisions an email/password account without a custom token', async () => {
  const calls: string[] = [];
  const adminAuth = {
    async createUser(input: { email: string; password: string }) { calls.push(`createUser:${input.email}`); return { uid: 'recorder-uid', email: input.email }; },
    async deleteUser(uid: string) { calls.push(`deleteUser:${uid}`); },
    async updateUser() {},
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  const result = await auth.createRecorder!('RECORDER@example.test', 'password', '+14155550123');
  assert.deepEqual(result, { user: { uid: 'recorder-uid', email: 'recorder@example.test', role: 'recorder' }, enrollmentRequired: true });
  assert.deepEqual(calls, ['createUser:recorder@example.test']);
});
test('Firebase recorder creation propagates account-creation errors', async () => {
  const adminAuth = {
    async createUser() { throw new Error('Firebase account creation failed'); },
    async deleteUser() { throw new Error('Not used'); },
    async updateUser() {},
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  await assert.rejects(auth.createRecorder!('recorder@example.test', 'password', '+14155550123'), /Firebase account creation failed/);
});

test('Firebase verification rejects first-factor-only tokens and accepts an enrolled daily SMS factor', async () => {
  const now = Math.floor(Date.now() / 1000);
  let secondFactor: string | undefined;
  const adminAuth = {
    async createUser() { throw new Error('Not used'); },
    async createCustomToken() { throw new Error('Not used'); },
    async deleteUser() {},
    async updateUser() {},
    async verifyIdToken() {
      return { uid: 'manager-uid', email: 'manager@example.test', auth_time: now, firebase: { sign_in_second_factor: secondFactor } };
    },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  assert.equal(await auth.verify('first-factor-token'), null);
  secondFactor = 'phone';
  const user = await auth.verify('mfa-token');
  assert.equal(user?.uid, 'manager-uid');
  assert.equal(user?.email, 'manager@example.test');
  assert.equal(user?.role, undefined);
  assert.equal(user?.smsAuthTime, now);
});
