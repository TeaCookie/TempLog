import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeAuthService, createFirebaseAuthService, type FirebaseAdminAuth } from './auth.js';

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

test('Firebase disable is reversible: only sets disabled and revokes tokens, preserving credentials (#144)', async () => {
  const calls: Array<{ uid: string; update?: Record<string, unknown> }> = [];
  let revokedUid: string | undefined;
  const adminAuth = {
    async createUser() { throw new Error('Not used'); },
    async deleteUser() { throw new Error('Not used'); },
    async updateUser(uid: string, update: Record<string, unknown>) { calls.push({ uid, update }); return {}; },
    async revokeRefreshTokens(uid: string) { revokedUid = uid; },
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  await auth.disableAccount!('recorder-uid');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uid, 'recorder-uid');
  // Exactly { disabled: true }: no password replacement, no phone removal.
  assert.deepEqual(calls[0].update, { disabled: true });
  assert.equal(revokedUid, 'recorder-uid');
  // The legacy alias keeps the same reversible semantics.
  await auth.disableRecorder!('recorder-uid');
  assert.deepEqual(calls[1].update, { disabled: true });
  await auth.enableAccount!('recorder-uid');
  assert.deepEqual(calls[2].update, { disabled: false });
});

test('fake disable ends every session but preserves password and phone; enable restores sign-in (#144)', async () => {
  const local = createFakeAuthService({ accounts: [
    { email: 'manager@example.test', password: 'manager-password', role: 'manager' },
    { email: 'recorder@example.test', password: 'recorder-password', phoneNumber: '+14155550123', role: 'recorder' },
  ] });
  const manager = await local.signIn!('manager@example.test', 'manager-password');
  const recorder = await local.signIn!('recorder@example.test', 'recorder-password');
  assert.ok(await local.verify(recorder.token));
  await local.disableAccount!('recorder@example.test');
  // The recorder session ended; the manager session is untouched.
  assert.equal(await local.verify(recorder.token), null);
  assert.ok(await local.verify(manager.token));
  // While disabled the (preserved) password cannot sign in.
  await assert.rejects(() => local.signIn!('recorder@example.test', 'recorder-password'));
  // The phone enrollment was preserved, not wiped: the number is still taken.
  await assert.rejects(
    () => local.createRecorder!('other@example.test', 'other-password', '+14155550123'),
    /already-exists/,
  );
  // Re-enable fully restores sign-in with the same password.
  await local.enableAccount!('recorder@example.test');
  const restored = await local.signIn!('recorder@example.test', 'recorder-password');
  assert.ok(await local.verify(restored.token));
  // And the phone is still taken afterwards.
  await assert.rejects(
    () => local.createRecorder!('another@example.test', 'other-password', '+14155550123'),
    /already-exists/,
  );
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

test('Firebase recorder creation stamps the role custom claim for enrollment routing (#134)', async () => {
  const claims: Array<{ uid: string; claims: Record<string, unknown> }> = [];
  const adminAuth = {
    async createUser(record: { email: string }) { return { uid: 'new-recorder-uid', email: record.email }; },
    async deleteUser() {},
    async updateUser() {},
    async revokeRefreshTokens() {},
    async setCustomUserClaims(uid: string, customClaims: Record<string, unknown>) { claims.push({ uid, claims: customClaims }); },
    async verifyIdToken() { throw new Error('Not used'); },
  } as unknown as FirebaseAdminAuth;
  const auth = createFirebaseAuthService({ adminAuth });
  const created = await auth.createRecorder!('new-recorder@example.test', 'new-password', '+14155550123');
  assert.equal(created.user.uid, 'new-recorder-uid');
  assert.equal(created.user.role, 'recorder');
  assert.equal(created.enrollmentRequired, true);
  assert.deepEqual(claims, [{ uid: 'new-recorder-uid', claims: { role: 'recorder' } }]);
});
