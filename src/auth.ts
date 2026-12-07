import { deleteApp, getApp, getApps, initializeApp } from 'firebase/app';
import { createRecorderMfaEnrollment, type RecorderMfaStep } from './recorder-mfa.js';
import {
  getAuth,
  inMemoryPersistence,
  getMultiFactorResolver,
  multiFactor,
  reload,
  onAuthStateChanged,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  RecaptchaVerifier,
  sendEmailVerification,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
} from 'firebase/auth';

export type SignedInUser = { uid: string; email: string; role: 'manager' | 'recorder'; sessionExpiresAt: number };

export class SmsSecondFactorRequired extends Error {
  constructor(readonly phoneNumber: string) {
    super(`Enter the SMS code sent to ${phoneNumber}`);
  }
}

let pendingSmsSignIn: {
  email: string;
  resolver: ReturnType<typeof getMultiFactorResolver>;
  verificationId: string;
} | undefined;


const useFakeProvider = import.meta.env.VITE_AUTH_PROVIDER !== 'firebase';
const fakeTokenKey = 'templog.fake-auth-token';

function firebaseAuth() {
  const config = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
  };
  const app = getApps().length ? getApp() : initializeApp(config);
  return getAuth(app);
}

async function currentFakeUser(): Promise<SignedInUser | null> {
  const token = localStorage.getItem(fakeTokenKey);
  if (!token) return null;
  const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    localStorage.removeItem(fakeTokenKey);
    return null;
  }
  return (await response.json() as { user: SignedInUser }).user;
}

async function verifyFirebaseSignIn(): Promise<SignedInUser> {
  const token = await firebaseAuth().currentUser?.getIdToken();
  if (!token) throw new Error('The API could not verify your sign-in');
  const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    await signOut(firebaseAuth());
    throw new Error('A valid SMS second factor is required');
  }
  return (await response.json() as { user: SignedInUser }).user;
}

export async function signIn(email: string, password: string, smsCode?: string): Promise<SignedInUser> {
  if (useFakeProvider) {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) throw new Error((await response.json() as { error: string }).error);
    const result = await response.json() as { token: string; user: SignedInUser };
    localStorage.setItem(fakeTokenKey, result.token);
    return result.user;
  }

  const auth = firebaseAuth();
  if (pendingSmsSignIn && pendingSmsSignIn.email === email.trim().toLowerCase()) {
    if (!smsCode) throw new SmsSecondFactorRequired('your registered phone');
    const credential = PhoneAuthProvider.credential(pendingSmsSignIn.verificationId, smsCode);
    const assertion = PhoneMultiFactorGenerator.assertion(credential);
    await pendingSmsSignIn.resolver.resolveSignIn(assertion);
    pendingSmsSignIn = undefined;
    return verifyFirebaseSignIn();
  }
  pendingSmsSignIn = undefined;

  try {
    await signInWithEmailAndPassword(auth, email, password);
    return await verifyFirebaseSignIn();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'auth/multi-factor-auth-required') {
      throw error;
    }

    const resolver = getMultiFactorResolver(auth, error as Parameters<typeof getMultiFactorResolver>[1]);
    const phoneHint = resolver.hints.find((hint) => hint.factorId === PhoneMultiFactorGenerator.FACTOR_ID);
    if (!phoneHint || !('phoneNumber' in phoneHint) || typeof phoneHint.phoneNumber !== 'string') {
      throw new Error('Your account has no enrolled SMS second factor. Ask an admin to set one up.');
    }

    const recaptcha = new RecaptchaVerifier(auth, 'sms-recaptcha', { size: 'invisible' });
    try {
      const verificationId = await new PhoneAuthProvider(auth).verifyPhoneNumber(
        { multiFactorHint: phoneHint, session: resolver.session },
        recaptcha,
      );
      pendingSmsSignIn = { email: email.trim().toLowerCase(), resolver, verificationId };
      throw new SmsSecondFactorRequired(phoneHint.phoneNumber);
    } finally {
      recaptcha.clear();
    }
  }
}

const recorderMfaEnrollment = createRecorderMfaEnrollment({
  async signInWithEmailAndPassword(email, password) {
    const app = initializeApp(firebaseAuth().app.options, 'templog-recorder-enrollment');
    const auth = getAuth(app);
    try {
      await setPersistence(auth, inMemoryPersistence);
      const credential = await signInWithEmailAndPassword(auth, email, password);
      const user = credential.user;
      return {
        async isEmailVerified() {
          await reload(user);
          return user.emailVerified;
        },
        sendEmailVerification: () => sendEmailVerification(user),
        async sendSmsCode(phoneNumber: string) {
          const session = await multiFactor(user).getSession();
          const recaptcha = new RecaptchaVerifier(auth, 'recorder-mfa-recaptcha', { size: 'invisible' });
          try {
            return await new PhoneAuthProvider(auth).verifyPhoneNumber({ phoneNumber, session }, recaptcha);
          } finally {
            recaptcha.clear();
          }
        },
        async enrollSmsCode(verificationId: string, code: string) {
          const phoneCredential = PhoneAuthProvider.credential(verificationId, code);
          const assertion = PhoneMultiFactorGenerator.assertion(phoneCredential);
          await multiFactor(user).enroll(assertion, 'Recorder phone');
        },
        async close() {
          await signOut(auth).catch(() => undefined);
          await deleteApp(app).catch(() => undefined);
        },
      };
    } catch (error) {
      await deleteApp(app).catch(() => undefined);
      throw error;
    }
  },
});

export async function beginRecorderSmsEnrollment(email: string, password: string, phoneNumber: string): Promise<RecorderMfaStep> {
  return recorderMfaEnrollment.begin(email, password, phoneNumber);
}

export async function sendRecorderSmsEnrollment(phoneNumber: string): Promise<RecorderMfaStep> {
  return recorderMfaEnrollment.sendSms(phoneNumber);
}

export async function completeRecorderSmsEnrollment(code: string): Promise<void> {
  await recorderMfaEnrollment.complete(code);
}

export async function cancelRecorderSmsEnrollment(): Promise<void> {
  await recorderMfaEnrollment.cancel();
}

export async function signOutUser(): Promise<void> {
  pendingSmsSignIn = undefined;
  await recorderMfaEnrollment.cancel();
  if (useFakeProvider) {
    localStorage.removeItem(fakeTokenKey);
    return;
  }
  await signOut(firebaseAuth());
}

export function observeUser(callback: (user: SignedInUser | null) => void): () => void {
  if (useFakeProvider) {
    let active = true;
    void currentFakeUser()
      .then((user) => { if (active) callback(user); })
      .catch(() => { if (active) callback(null); });
    return () => { active = false; };
  }

  return onAuthStateChanged(firebaseAuth(), async (firebaseUser) => {
    if (!firebaseUser) {
      callback(null);
      return;
    }
    try {
      const token = await firebaseUser.getIdToken();
      const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) {
        await signOut(firebaseAuth());
        callback(null);
        return;
      }
      callback((await response.json() as { user: SignedInUser }).user);
    } catch {
      callback(null);
    }
  });
}

export async function getApiToken(): Promise<string | null> {
  if (useFakeProvider) return localStorage.getItem(fakeTokenKey);
  return firebaseAuth().currentUser?.getIdToken() ?? null;
}
