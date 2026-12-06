import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { dailySmsSessionExpiresAt, isValidDailySmsSession, SESSION_LIFETIME_MS } from './session-policy.js';

export type UserRole = 'admin' | 'recorder';

export type AuthUser = {
  uid: string;
  email: string;
  role: UserRole;
  sessionExpiresAt?: number;
};

export type AuthService = {
  readonly provider: 'fake' | 'firebase';
  signIn?(email: string, password: string): Promise<{ token: string; user: AuthUser }>;
  createRecorder?(email: string, password: string, phoneNumber: string): Promise<{ user: AuthUser; enrollmentToken?: string }>;
  verify(token: string): Promise<AuthUser | null>;
};

type FakeAccount = {
  email: string;
  password: string;
  phoneNumber?: string;
  role: UserRole;
};

class RecorderAccountError extends Error {
  constructor(readonly reason: 'already-exists' | 'invalid') { super(reason); }
}

function equalSecret(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const providedBytes = Buffer.from(provided);
  return expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes);
}

export function createFakeAuthService(options: {
  accounts: FakeAccount[];
  now?: () => number;
}): AuthService {
  const accounts = [...options.accounts];
  const sessions = new Map<string, { user: AuthUser; expiresAt: number }>();
  const now = options.now ?? Date.now;

  return {
    provider: 'fake',
    async signIn(email, password) {
      const account = accounts.find((candidate) =>
        candidate.email.toLowerCase() === email.trim().toLowerCase() && equalSecret(candidate.password, password));
      if (!account) throw new Error('Invalid email or password');

      // The fake provider represents a completed local sign-in, including its mocked second factor.
      const signedInAt = now();
      const expiresAt = Math.min(signedInAt + SESSION_LIFETIME_MS, dailySmsSessionExpiresAt(signedInAt / 1000));
      const user = { uid: account.email.toLowerCase(), email: account.email, role: account.role, sessionExpiresAt: expiresAt };
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, { user, expiresAt });
      return { token, user };
    },
    async createRecorder(email, password, phoneNumber) {
      const normalizedEmail = email.trim().toLowerCase();
      if (accounts.some((account) => account.email.toLowerCase() === normalizedEmail || account.phoneNumber === phoneNumber)) {
        throw new RecorderAccountError('already-exists');
      }
      const account = { email: normalizedEmail, password, phoneNumber, role: 'recorder' as const };
      accounts.push(account);
      return { user: { uid: normalizedEmail, email: normalizedEmail, role: account.role } };
    },
    async verify(token) {
      const session = sessions.get(token);
      if (!session) return null;
      if (session.expiresAt <= now()) {
        sessions.delete(token);
        return null;
      }
      return session.user;
    },
  };
}

export type FirebaseAdminAuth = Pick<ReturnType<typeof getAuth>, 'createUser' | 'createCustomToken' | 'deleteUser' | 'verifyIdToken'>;

export function createFirebaseAuthService(options: {
  projectId?: string;
  clientEmail?: string;
  privateKey?: string;
  adminUid?: string;
  adminAuth?: FirebaseAdminAuth;
}): AuthService {
  const { projectId, clientEmail, privateKey, adminUid } = options;
  let adminAuth = options.adminAuth;
  if (!adminAuth) {
    if (!projectId || !clientEmail || !privateKey) {
      throw new Error('Firebase Auth requires FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY');
    }
    const app = getApps()[0] ?? initializeApp({
      credential: cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') }),
      projectId,
    });
    adminAuth = getAuth(app);
  }

  return {
    provider: 'firebase',
    async createRecorder(email, password, phoneNumber) {
      try {
        const user = await adminAuth!.createUser({ email: email.trim().toLowerCase(), password, phoneNumber });
        try {
          const enrollmentToken = await adminAuth!.createCustomToken(user.uid);
          return {
            user: { uid: user.uid, email: user.email!, role: 'recorder' },
            enrollmentToken,
          };
        } catch (error) {
          await adminAuth!.deleteUser(user.uid).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if ((error as { code?: string })?.code === 'auth/email-already-exists' ||
            (error as { code?: string })?.code === 'auth/phone-number-already-exists') throw new RecorderAccountError('already-exists');
        if ((error as { code?: string })?.code === 'auth/invalid-phone-number' ||
            (error as { code?: string })?.code === 'auth/invalid-password' ||
            (error as { code?: string })?.code === 'auth/invalid-email') throw new RecorderAccountError('invalid');
        throw error;
      }
    },
    async verify(token) {
      try {
        const decoded = await adminAuth!.verifyIdToken(token);
        if (
          !decoded.email ||
          !isValidDailySmsSession(decoded.auth_time, decoded.firebase?.sign_in_second_factor)
        ) return null;
        return {
          uid: decoded.uid,
          email: decoded.email,
          role: adminUid && decoded.uid === adminUid ? 'admin' : 'recorder',
          sessionExpiresAt: dailySmsSessionExpiresAt(decoded.auth_time),
        };
      } catch {
        return null;
      }
    },
  };
}

export function createAuthService(env: NodeJS.ProcessEnv = process.env): AuthService {
  const provider = env.AUTH_PROVIDER ?? (env.NODE_ENV === 'production' ? 'firebase' : 'fake');
  if (provider === 'fake') {
    if (env.NODE_ENV === 'production') throw new Error('The fake auth provider cannot be used in production');
    return createFakeAuthService({
      accounts: [
        { email: env.FAKE_ADMIN_EMAIL ?? 'admin@example.test', password: env.FAKE_ADMIN_PASSWORD ?? 'admin-test-password', role: 'admin' },
        { email: env.FAKE_RECORDER_EMAIL ?? 'recorder@example.test', password: env.FAKE_RECORDER_PASSWORD ?? 'recorder-test-password', role: 'recorder' },
      ],
    });
  }
  if (provider !== 'firebase') throw new Error(`Unsupported auth provider: ${provider}`);
  return createFirebaseAuthService({
    projectId: env.FIREBASE_PROJECT_ID,
    clientEmail: env.FIREBASE_CLIENT_EMAIL,
    privateKey: env.FIREBASE_PRIVATE_KEY,
    adminUid: env.FIREBASE_ADMIN_UID,
  });
}
