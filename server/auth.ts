import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

export type UserRole = 'admin' | 'recorder';

export type AuthUser = {
  uid: string;
  email: string;
  role: UserRole;
  sessionExpiresAt: number;
};

export type AuthService = {
  readonly provider: 'fake' | 'firebase';
  signIn?(email: string, password: string): Promise<{ token: string; user: AuthUser }>;
  verify(token: string): Promise<AuthUser | null>;
};

type FakeAccount = {
  email: string;
  password: string;
  role: UserRole;
};

const SESSION_LIFETIME_MS = 16 * 60 * 60 * 1000;

export function isValidDailySmsSession(authTimeSeconds: number, secondFactor: string | undefined, nowMs = Date.now()): boolean {
  const ageMs = nowMs - authTimeSeconds * 1000;
  if (secondFactor !== 'phone' || ageMs < 0 || ageMs > SESSION_LIFETIME_MS) return false;

  // A second factor is valid through its UTC calendar day, even when its 16-hour session ends sooner.
  return new Date(authTimeSeconds * 1000).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
}

export function dailySmsSessionExpiresAt(authTimeSeconds: number): number {
  const signedInAt = new Date(authTimeSeconds * 1000);
  const nextUtcDay = Date.UTC(signedInAt.getUTCFullYear(), signedInAt.getUTCMonth(), signedInAt.getUTCDate() + 1);
  return Math.min(authTimeSeconds * 1000 + SESSION_LIFETIME_MS, nextUtcDay);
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
  const sessions = new Map<string, { user: AuthUser; expiresAt: number }>();
  const now = options.now ?? Date.now;

  return {
    provider: 'fake',
    async signIn(email, password) {
      const account = options.accounts.find((candidate) =>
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

export function createFirebaseAuthService(options: {
  projectId?: string;
  clientEmail?: string;
  privateKey?: string;
  adminUid?: string;
}): AuthService {
  const { projectId, clientEmail, privateKey, adminUid } = options;
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('Firebase Auth requires FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY');
  }

  const app = getApps()[0] ?? initializeApp({
    credential: cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') }),
    projectId,
  });

  return {
    provider: 'firebase',
    async verify(token) {
      try {
        const decoded = await getAuth(app).verifyIdToken(token);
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
