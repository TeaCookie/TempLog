import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { PushProof } from './push/PushProof';
import { AdminReadings } from './readings/AdminReadings';
import { getApiToken, observeUser, signIn, signOutUser, SmsSecondFactorRequired, type SignedInUser } from './auth';
import { ReadingForm } from './readings/ReadingForm';

function App() {
  const [status, setStatus] = React.useState('Checking local services…');
  const [currentTime, setCurrentTime] = React.useState<string>();
  const [user, setUser] = React.useState<SignedInUser | null>(null);
  const [authReady, setAuthReady] = React.useState(false);
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [authError, setAuthError] = React.useState('');
  const [smsRequired, setSmsRequired] = React.useState(false);
  const [smsCode, setSmsCode] = React.useState('');
  const [smsPhone, setSmsPhone] = React.useState('');
  const [sessionStatus, setSessionStatus] = React.useState('');
  const [recorderEmail, setRecorderEmail] = React.useState('');
  const [recorderPassword, setRecorderPassword] = React.useState('');
  const [recorderPhone, setRecorderPhone] = React.useState('');
  const [recorderStatus, setRecorderStatus] = React.useState('');

  React.useEffect(() => {
    const stopObserving = observeUser((signedInUser) => {
      setUser(signedInUser);
      setAuthReady(true);
    });
    let active = true;
    fetch('/api/health')
      .then(async (response) => {
        const result: { status: string; database: string; currentTime?: string } = await response.json();
        if (active) {
          setStatus(response.ok ? `API and ${result.database} database connected` : 'Service unavailable');
          setCurrentTime(result.currentTime);
        }
      })
      .catch(() => {
        if (active) setStatus('Service unavailable');
      });
    return () => {
      active = false;
      stopObserving();
    };
  }, []);

  React.useEffect(() => {
    if (user?.role !== 'admin') {
      setSessionStatus('');
      return;
    }
    let active = true;
    void getApiToken().then(async (token) => {
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Could not load sessions');
      const result = await response.json() as { sessions: unknown[] };
      if (active) setSessionStatus(`${result.sessions.length} sessions`);
    }).catch((error: unknown) => {
      if (active) setSessionStatus(error instanceof Error ? error.message : 'Could not load sessions');
    });
    return () => { active = false; };
  }, [user]);

  async function submitSignIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError('');
    try {
      setUser(await signIn(email, password));
      setPassword('');
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Sign-in failed');
    }
  }

  async function submitSignOut() {
    await signOutUser();
    setUser(null);
    setSessionStatus('');
  }

  async function submitCreateRecorder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecorderStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/recorders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: recorderEmail, password: recorderPassword, phoneNumber: recorderPhone }),
      });
      const result = await response.json() as { error?: string; user?: { email: string } };
      if (!response.ok) throw new Error(result.error ?? 'Could not create recorder account');
      setRecorderStatus(`Recorder account created for ${result.user?.email ?? recorderEmail}`);
      setRecorderEmail('');
      setRecorderPassword('');
      setRecorderPhone('');
    } catch (error) {
      setRecorderStatus(error instanceof Error ? error.message : 'Could not create recorder account');
    }
  }

  return (
    <main>
      <h1>TempLog</h1>
      <p>Cooler temperature logging</p>
      <output aria-live="polite">{status}</output>
      {!authReady ? <p>Checking sign-in…</p> : user ? (
        <section aria-label="Signed-in account">
          <p>Signed in as {user.email} ({user.role})</p>
          {user.role === 'admin' ? (
            <section aria-label="Admin dashboard">
              <h2>Admin dashboard</h2>
              <output aria-live="polite">{sessionStatus || 'Loading sessions…'}</output>
              <form aria-label="Create recorder account" onSubmit={(event) => void submitCreateRecorder(event)}>
                <h3>Create recorder account</h3>
                <label>
                  Email
                  <input autoComplete="email" type="email" value={recorderEmail} onChange={(event) => setRecorderEmail(event.target.value)} required />
                </label>
                <label>
                  Temporary password
                  <input autoComplete="new-password" type="password" minLength={6} value={recorderPassword} onChange={(event) => setRecorderPassword(event.target.value)} required />
                </label>
                <label>
                  Phone number (E.164)
                  <input autoComplete="tel" type="tel" placeholder="+14155550123" value={recorderPhone} onChange={(event) => setRecorderPhone(event.target.value)} required />
                </label>
                {recorderStatus && <p role="status">{recorderStatus}</p>}
                <button type="submit">Create recorder</button>
              </form>
              <form aria-label="Create recorder account" onSubmit={(event) => void submitCreateRecorder(event)}>
                <h3>Create recorder account</h3>
                <label>
                  Email
                  <input autoComplete="email" type="email" value={recorderEmail} onChange={(event) => setRecorderEmail(event.target.value)} required />
                </label>
                <label>
                  Temporary password
                  <input autoComplete="new-password" type="password" minLength={6} value={recorderPassword} onChange={(event) => setRecorderPassword(event.target.value)} required />
                </label>
                <label>
                  Phone number (E.164)
                  <input autoComplete="tel" type="tel" placeholder="+14155550123" value={recorderPhone} onChange={(event) => setRecorderPhone(event.target.value)} required />
                </label>
                {recorderStatus && <p role="status">{recorderStatus}</p>}
                <button type="submit">Create recorder</button>
              </form>
              <section className="empty-state" aria-label="Temperature log">
                <h3>No readings yet</h3>
                <p>Your temperature log is ready for its first session.</p>
                {currentTime && <time data-testid="api-time" dateTime={currentTime}>API time: {new Date(currentTime).toLocaleString()}</time>}
              </section>
              <ReadingForm />
              <PushProof />
            </section>
          ) : (
            <>
              <p>Your recorder account cannot open the admin dashboard.</p>
              <ReadingForm />
            </>
          )}
          <button type="button" onClick={() => void submitSignOut()}>Sign out</button>
        </section>
      ) : (
        <form aria-label="Sign in" onSubmit={(event) => void submitSignIn(event)}>
          <h2>Sign in</h2>
          <label>
            Email
            <input autoComplete="username" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            Password
            <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {authError && <p role="alert">{authError}</p>}
          <button type="submit">Sign in</button>
        </form>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

  React.useEffect(() => {
    const stopObserving = observeUser((signedInUser) => {
      setUser(signedInUser);
      setAuthReady(true);
    });
    let active = true;
    fetch('/api/health')
      .then(async (response) => {
        const result: { status: string; database: string; currentTime?: string } = await response.json();
        if (active) {
          setStatus(response.ok ? `API and ${result.database} database connected` : 'Service unavailable');
          setCurrentTime(result.currentTime);
        }
      })
      .catch(() => {
        if (active) setStatus('Service unavailable');
      });
    return () => {
      active = false;
      stopObserving();
    };
  }, []);

  React.useEffect(() => {
    if (user?.role !== 'admin') {
      setSessionStatus('');
      return;
    }
    let active = true;
    void getApiToken().then(async (token) => {
      if (!token) throw new Error('Your sign-in has expired');
      const response = await fetch('/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Could not load sessions');
      const result = await response.json() as { sessions: unknown[] };
      if (active) setSessionStatus(`${result.sessions.length} sessions`);
    }).catch((error: unknown) => {
      if (active) setSessionStatus(error instanceof Error ? error.message : 'Could not load sessions');
    });
    return () => { active = false; };
  }, [user]);

  React.useEffect(() => {
    if (!user) return;
    const remaining = user.sessionExpiresAt - Date.now();
    if (remaining <= 0) {
      void submitSignOut();
      return;
    }
    const timer = window.setTimeout(() => { void submitSignOut(); }, remaining);
    return () => window.clearTimeout(timer);
  }, [user]);

  async function submitSignIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError('');
    try {
      setUser(await signIn(email, password, smsRequired ? smsCode : undefined));
      setPassword('');
      setSmsRequired(false);
      setSmsCode('');
    } catch (error) {
      if (error instanceof SmsSecondFactorRequired) {
        setSmsRequired(true);
        setSmsPhone(error.phoneNumber);
        setSmsCode('');
      } else {
        setAuthError(error instanceof Error ? error.message : 'Sign-in failed');
      }
    }
  }

  async function submitSignOut() {
    await signOutUser();
    setUser(null);
    setSessionStatus('');
  }

  return (
    <main>
      <h1>TempLog</h1>
      <p>Cooler temperature logging</p>
      <output aria-live="polite">{status}</output>
      {!authReady ? <p>Checking sign-in…</p> : user ? (
        <section aria-label="Signed-in account">
          <p>Signed in as {user.email} ({user.role})</p>
          {user.role === 'admin' ? (
            <section aria-label="Admin dashboard">
              <h2>Admin dashboard</h2>
              <output aria-live="polite">{sessionStatus || 'Loading sessions…'}</output>
              <section className="empty-state" aria-label="Temperature log">
                <h3>No readings yet</h3>
                <p>Your temperature log is ready for its first session.</p>
                {currentTime && <time data-testid="api-time" dateTime={currentTime}>API time: {new Date(currentTime).toLocaleString()}</time>}
              </section>
              <ReadingForm />
              <AdminReadings />
              <PushProof />
            </section>
          ) : (
            <>
              <p>Your recorder account cannot open the admin dashboard.</p>
              <ReadingForm />
            </>
          )}
          <button type="button" onClick={() => void submitSignOut()}>Sign out</button>
        </section>
      ) : (
        <form aria-label="Sign in" onSubmit={(event) => void submitSignIn(event)}>
          <h2>Sign in</h2>
          <label>
            Email
            <input autoComplete="username" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            Password
            <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={smsRequired} />
          </label>
          {smsRequired && <label>
            SMS code sent to {smsPhone}
            <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]*" value={smsCode} onChange={(event) => setSmsCode(event.target.value)} required />
          </label>}
          <div id="sms-recaptcha" aria-hidden="true" />
          {authError && <p role="alert">{authError}</p>}
          <button type="submit">{smsRequired ? 'Verify code' : 'Sign in'}</button>
        </form>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
