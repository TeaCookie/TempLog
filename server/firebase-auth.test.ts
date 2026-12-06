import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFirebaseAuthService, type FirebaseAdminAuth } from './auth.js';

test('Firebase recorder creation provisions an enrollment custom token for client MFA', async () => {
  const calls: string[] = [];
  const adminAuth = {
    async createUser(input: { email: string; password: string }) { calls.push(`createUser:${input.email}`); return { uid: 'recorder-uid', email: input.email }; },
    async createCustomToken(uid: string) { calls.push(`createCustomToken:${uid}`); return 'firebase-custom-enrollment-token'; },
    async deleteUser(uid: string) { calls.push(`deleteUser:${uid}`); },
    async updateUser() {},
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  const result = await auth.createRecorder!('RECORDER@example.test', 'password', '+14155550123');
  assert.deepEqual(result, { user: { uid: 'recorder-uid', email: 'recorder@example.test', role: 'recorder' }, enrollmentToken: 'firebase-custom-enrollment-token' });
  assert.deepEqual(calls, ['createUser:recorder@example.test', 'createCustomToken:recorder-uid']);
});
test('Firebase recorder creation rolls back if enrollment-token provisioning fails', async () => {
  const calls: string[] = [];
  const adminAuth = {
    async createUser() { return { uid: 'incomplete-recorder', email: 'recorder@example.test' }; },
    async createCustomToken() { throw new Error('Custom token generation failed'); },
    async deleteUser(uid: string) { calls.push(uid); },
    async updateUser() {},
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  await assert.rejects(auth.createRecorder!('recorder@example.test', 'password', '+14155550123'), /Custom token generation failed/);
  assert.deepEqual(calls, ['incomplete-recorder']);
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
});
