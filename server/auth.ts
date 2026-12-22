import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { dailySmsSessionExpiresAt, isValidDailySmsSession, SESSION_LIFETIME_MS } from './session-policy.js';

export type UserRole = 'manager' | 'recorder';
export type AuthUser = {
  uid: string;
  email: string;
  role?: UserRole;
  isOwner?: boolean;
  sessionExpiresAt?: number;
  // Epoch seconds of the SMS second-factor authentication for this session.
  // Firebase: decoded token `auth_time` (only set when the phone factor is the
  // valid daily factor). Fake provider: the simulated sign-in time. Device
  // registration (#71) binds this time to a registered device; #76 may reuse it.
  smsAuthTime?: number;
};
export type AuthService = {
  readonly provider: 'fake' | 'firebase';
  signIn?(email: string, password: string): Promise<{ token: string; user: AuthUser }>;
  createRecorder?(email: string, password: string, phoneNumber: string): Promise<{ user: AuthUser; enrollmentRequired?: boolean }>;
  // Owner-creates-manager (#134 follow-up): like createRecorder but for a
  // manager account (never the designated owner — that stays CLI-only).
  createManager?(email: string, password: string, phoneNumber: string): Promise<{ user: AuthUser; enrollmentRequired?: boolean }>;
  // Reversible account disable/enable (issue #144): disabling blocks
  // sign-in and revokes sessions but preserves the password and phone
  // enrollment, so enabling fully restores the account.
  disableAccount?(uid: string): Promise<void>;
  enableAccount?(uid: string): Promise<void>;
  // Legacy aliases kept for existing callers; disableRecorder now has
  // the same reversible semantics as disableAccount (no credential wipe).
  disableRecorder?(uid: string): Promise<void>;
  deleteRecorder?(uid: string): Promise<void>;
  deleteAccount?(uid: string): Promise<void>;
  verify(token: string): Promise<AuthUser | null>;
};
type FakeAccount = { email: string; password: string; phoneNumber?: string; role: UserRole; disabled?: boolean };
class RecorderAccountError extends Error {
  constructor(readonly reason: 'already-exists' | 'invalid') { super(reason); }
}
function equalSecret(expected: string, provided: string): boolean {
  const a = Buffer.from(expected), b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function createFakeAuthService(options: { accounts: FakeAccount[]; now?: () => number }): AuthService {
  const accounts = [...options.accounts];
  const sessions = new Map<string, { user: AuthUser; expiresAt: number }>();
  const now = options.now ?? Date.now;
  // Reversible disable (issue #144): block sign-in and end every live
  // session while preserving password and phone enrollment.
  const disableAccount = async (uid: string): Promise<void> => {
    const account = accounts.find(a => a.email.toLowerCase() === uid.toLowerCase());
    if (account) account.disabled = true;
    for (const [existingToken, existing] of sessions) {
      if (existing.user.uid.toLowerCase() === uid.toLowerCase()) sessions.delete(existingToken);
    }
  };
  const enableAccount = async (uid: string): Promise<void> => {
    const account = accounts.find(a => a.email.toLowerCase() === uid.toLowerCase());
    if (account) account.disabled = false;
  };
  return {
    provider: 'fake',
    async signIn(email, password) {
      const account = accounts.find(a => a.email.toLowerCase() === email.trim().toLowerCase());
      // Disabled accounts cannot sign in (issue #144); the failure is the
      // same generic credential error so sign-in never reveals the state.
      if (!account || account.disabled || !equalSecret(account.password, password)) throw new Error('Invalid email or password');
      const signedInAt = now();
      const expiresAt = Math.min(signedInAt + SESSION_LIFETIME_MS, dailySmsSessionExpiresAt(signedInAt / 1000));
      const user: AuthUser = { uid: account.email.toLowerCase(), email: account.email, role: account.role, sessionExpiresAt: expiresAt, smsAuthTime: Math.floor(signedInAt / 1000) };
      const token = randomBytes(32).toString('base64url');
      // Single active recorder sign-in (issue #76): a new recorder sign-in
      // revokes every prior recorder token for the account, so verify() —
      // checked on every recorder request — rejects the old device session.
      // Managers are exempt and may hold several concurrent sessions.
      if (account.role === 'recorder') {
        for (const [existingToken, existing] of sessions) {
          if (existing.user.uid === user.uid) sessions.delete(existingToken);
        }
      }
      sessions.set(token, { user, expiresAt });
      return { token, user };
    },
    async createRecorder(email, password, phoneNumber) {
      const normalizedEmail = email.trim().toLowerCase();
      if (accounts.some(a => a.email.toLowerCase() === normalizedEmail || (phoneNumber !== '' && a.phoneNumber === phoneNumber))) throw new RecorderAccountError('already-exists');
      const account = { email: normalizedEmail, password, phoneNumber, role: 'recorder' as const };
      accounts.push(account);
      return { user: { uid: normalizedEmail, email: normalizedEmail, role: 'recorder' } };
    },
    async createManager(email, password, phoneNumber) {
      const normalizedEmail = email.trim().toLowerCase();
      if (accounts.some(a => a.email.toLowerCase() === normalizedEmail || (phoneNumber !== '' && a.phoneNumber === phoneNumber))) throw new RecorderAccountError('already-exists');
      const account = { email: normalizedEmail, password, phoneNumber, role: 'manager' as const };
      accounts.push(account);
      return { user: { uid: normalizedEmail, email: normalizedEmail, role: 'manager' } };
    },
    disableAccount,
    enableAccount,
    async disableRecorder(uid) { await disableAccount(uid); },
    async deleteRecorder(uid) {
      const index = accounts.findIndex(a => a.email.toLowerCase() === uid.toLowerCase());
      if (index >= 0) accounts.splice(index, 1);
      for (const [existingToken, existing] of sessions) {
        if (existing.user.uid.toLowerCase() === uid.toLowerCase()) sessions.delete(existingToken);
      }
    },
    async deleteAccount(uid) {
      const index = accounts.findIndex(a => a.email.toLowerCase() === uid.toLowerCase());
      if (index >= 0) accounts.splice(index, 1);
      for (const [existingToken, existing] of sessions) {
        if (existing.user.uid.toLowerCase() === uid.toLowerCase()) sessions.delete(existingToken);
      }
    },
    async verify(token) {
      const session = sessions.get(token);
      if (!session || session.expiresAt <= now()) { sessions.delete(token); return null; }
      return session.user;
    },
  };
}
export type FirebaseAdminAuth = Pick<ReturnType<typeof getAuth>, 'createUser' | 'deleteUser' | 'updateUser' | 'verifyIdToken' | 'revokeRefreshTokens' | 'setCustomUserClaims'>;
export function createFirebaseAuthService(options: { projectId?: string; clientEmail?: string; privateKey?: string; adminAuth?: FirebaseAdminAuth }): AuthService {
  let adminAuth = options.adminAuth;
  if (!adminAuth) {
    const { projectId, clientEmail, privateKey } = options;
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
      // Local emulator (#136 UI harness): no service-account credentials;
      // the Admin SDK talks to the emulator named by the env host.
      const app = getApps()[0] ?? initializeApp({ projectId: projectId ?? 'demo-templog' });
      adminAuth = getAuth(app);
    } else {
      if (!projectId || !clientEmail || !privateKey) throw new Error('Firebase Auth requires FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY');
      const app = getApps()[0] ?? initializeApp({ credential: cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') }), projectId });
      adminAuth = getAuth(app);
    }
  }
  return {
    provider: 'firebase',
    async createRecorder(email, password, _phoneNumber) {
      try {
        const user = await adminAuth!.createUser({ email: email.trim().toLowerCase(), password });
        // Role custom claim (#134): the client reads it from its own ID
        // token to route first-factor sign-ins to recorder enrollment,
        // without any server endpoint revealing roles. Best-effort: a
        // missing claim falls back to the UI account-type picker.
        await adminAuth!.setCustomUserClaims?.(user.uid, { role: 'recorder' }).catch(() => undefined);
        return { user: { uid: user.uid, email: user.email!, role: 'recorder' }, enrollmentRequired: true };
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'auth/email-already-exists' || code === 'auth/phone-number-already-exists') throw new RecorderAccountError('already-exists');
        if (code === 'auth/invalid-phone-number' || code === 'auth/invalid-password' || code === 'auth/invalid-email') throw new RecorderAccountError('invalid');
        throw error;
      }
    },
    async disableAccount(uid) {
      // Reversible disable (issue #144, replacing the destructive #31
      // reset): set only `disabled` and revoke refresh tokens so every
      // existing session (including the active recorder device session)
      // ends. The password and phone enrollment are preserved untouched,
      // so enabling the account fully restores sign-in. The app_users
      // row is also deactivated and its recorder stamp cleared by the
      // caller, so a still-unexpired ID token is rejected server-side.
      await adminAuth!.updateUser(uid, { disabled: true });
      await adminAuth!.revokeRefreshTokens?.(uid);
    },
    async enableAccount(uid) {
      await adminAuth!.updateUser(uid, { disabled: false });
    },
    async disableRecorder(uid) {
      await adminAuth!.updateUser(uid, { disabled: true });
      await adminAuth!.revokeRefreshTokens?.(uid);
    },
    async createManager(email, password, _phoneNumber) {
      try {
        const user = await adminAuth!.createUser({ email: email.trim().toLowerCase(), password });
        // Role claim for enrollment routing, as in createRecorder.
        await adminAuth!.setCustomUserClaims?.(user.uid, { role: 'manager' }).catch(() => undefined);
        return { user: { uid: user.uid, email: user.email!, role: 'manager' }, enrollmentRequired: true };
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'auth/email-already-exists' || code === 'auth/phone-number-already-exists') throw new RecorderAccountError('already-exists');
        if (code === 'auth/invalid-phone-number' || code === 'auth/invalid-password' || code === 'auth/invalid-email') throw new RecorderAccountError('invalid');
        throw error;
      }
    },
    async deleteRecorder(uid) { await adminAuth!.deleteUser(uid); },
    async deleteAccount(uid) { await adminAuth!.deleteUser(uid); },
    async verify(token) {
      try {
        const decoded = await adminAuth!.verifyIdToken(token);
        if (!decoded.email || !isValidDailySmsSession(decoded.auth_time, decoded.firebase?.sign_in_second_factor)) return null;
        return { uid: decoded.uid, email: decoded.email, sessionExpiresAt: dailySmsSessionExpiresAt(decoded.auth_time), smsAuthTime: decoded.auth_time };
      } catch { return null; }
    },
  };
}
export function createAuthService(env: NodeJS.ProcessEnv = process.env): AuthService {
  const provider = env.AUTH_PROVIDER ?? (env.NODE_ENV === 'production' ? 'firebase' : 'fake');
  if (provider === 'fake') {
    if (env.NODE_ENV === 'production') throw new Error('The fake auth provider cannot be used in production');
    const accounts: FakeAccount[] = [
      { email: env.FAKE_MANAGER_EMAIL ?? 'manager@example.test', password: env.FAKE_MANAGER_PASSWORD ?? 'manager-test-password', role: 'manager' },
      { email: env.FAKE_RECORDER_EMAIL ?? 'recorder@example.test', password: env.FAKE_RECORDER_PASSWORD ?? 'recorder-test-password', role: 'recorder' },
    ];
    // #136 mock harness: an optional second manager so the Docker/fake stack
    // can exercise multi-manager flows (owner + second manager onboarding)
    // without Firebase. Fake sign-in upserts the app_users role row, so no
    // provisioning CLI step is needed for this local-only account. The fake
    // provider is refused in production (above), so this cannot reach prod.
    if (env.FAKE_SECOND_MANAGER_EMAIL || env.FAKE_SECOND_MANAGER_PASSWORD) {
      accounts.push({
        email: env.FAKE_SECOND_MANAGER_EMAIL ?? 'manager2@example.test',
        password: env.FAKE_SECOND_MANAGER_PASSWORD ?? 'manager2-test-password',
        role: 'manager',
      });
    }
    return createFakeAuthService({ accounts });
  }
  if (provider !== 'firebase') throw new Error(`Unsupported auth provider: ${provider}`);
  return createFirebaseAuthService({ projectId: env.FIREBASE_PROJECT_ID, clientEmail: env.FIREBASE_CLIENT_EMAIL, privateKey: env.FIREBASE_PRIVATE_KEY });
}
