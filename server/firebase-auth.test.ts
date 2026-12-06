import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFirebaseAuthService, type FirebaseAdminAuth } from './auth.js';

test('Firebase recorder creation provisions an enrollment custom token for the client MFA step', async () => {
  const calls: string[] = [];
  const adminAuth = {
    async createUser(input: { email: string; password: string; phoneNumber?: string }) {
      calls.push(`createUser:${input.email}:phoneNumber=${String(input.phoneNumber)}`);
      return { uid: 'recorder-uid', email: input.email };
    },
    async createCustomToken(uid: string) {
      calls.push(`createCustomToken:${uid}`);
      return 'firebase-custom-enrollment-token';
    },
    async deleteUser(uid: string) {
      calls.push(`deleteUser:${uid}`);
    },
    async verifyIdToken() {
      throw new Error('Not used in this test');
    },
  } as unknown as FirebaseAdminAuth;

  const auth = createFirebaseAuthService({ adminUid: 'admin-uid', adminAuth });
  const result = await auth.createRecorder!('RECORDER@example.test', 'password', '+14155550123');

  assert.deepEqual(result, {
    user: { uid: 'recorder-uid', email: 'recorder@example.test', role: 'recorder' },
    enrollmentToken: 'firebase-custom-enrollment-token',
  });
  assert.deepEqual(calls, [
    'createUser:recorder@example.test:phoneNumber=undefined',
    'createCustomToken:recorder-uid',
  ]);
});

test('Firebase recorder creation rolls back the account if enrollment-token provisioning fails', async () => {
  const calls: string[] = [];
  const adminAuth = {
    async createUser() {
      return { uid: 'incomplete-recorder', email: 'recorder@example.test' };
    },
    async createCustomToken() {
      throw new Error('Custom token generation failed');
    },
    async deleteUser(uid: string) {
      calls.push(uid);
    },
    async verifyIdToken() {
      throw new Error('Not used in this test');
    },
  } as unknown as FirebaseAdminAuth;

  const auth = createFirebaseAuthService({ adminAuth });
  await assert.rejects(
    auth.createRecorder!('recorder@example.test', 'password', '+14155550123'),
    /Custom token generation failed/,
  );
  assert.deepEqual(calls, ['incomplete-recorder']);
});
