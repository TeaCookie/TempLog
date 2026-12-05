import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth';

export type SignedInUser = { uid: string; email: string; role: 'admin' | 'recorder' };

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

export async function signIn(email: string, password: string): Promise<SignedInUser> {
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

  const credential = await signInWithEmailAndPassword(firebaseAuth(), email, password);
  const token = await credential.user.getIdToken();
  const response = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error('The API could not verify your sign-in');
  return (await response.json() as { user: SignedInUser }).user;
}

export async function signOutUser(): Promise<void> {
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
