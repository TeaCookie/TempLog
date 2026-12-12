import React from 'react';
import { getApiToken } from '../auth';
import {
  ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY,
  getPublicKeyFingerprint,
  normalizeFingerprint,
} from './admin-key-crypto';
import { encryptSession, type EncryptedSession } from './session-crypto';
import {
  buildSnapshotPayload,
  createBrowserLocalSessionStore,
  probeBrowserLocalSessionStorage,
  type CellChange,
  type LocalCells,
  type LocalSessionState,
  type LocalSessionStore,
  type ReadingField,
  type RecordedCell,
} from './local-session-store';
import {
  conflictMessage,
  draftAckAccepted,
  finalizeAckAccepted,
  httpSyncError,
  isRevokedStatus,
  REVOKED_SIGN_IN_MESSAGE,
  serverSessionOf,
  syncCompleteAckAccepted,
  type SessionAckBody,
} from './session-sync';
import { applyVoiceNumber, playRejectSound, useVoiceEntry } from './voice-entry';

type FocusedCell = { row: number; field: ReadingField };

const ROW_COUNT = 50;
const FIELDS: ReadingField[] = ['temp', 'product'];
let cachedAdminPublicKey: string | undefined;

function changedCell(previous: RecordedCell | undefined, change: CellChange): RecordedCell {
  const history = [...(previous?.history ?? []), change];
  return change.state === 'value' ? { state: 'value', value: change.value, history } : { state: 'empty', history };
}
function emptyCells(): LocalCells {
  return Array.from({ length: ROW_COUNT }, () => ({}));
}

function cellsHaveEntries(cells: LocalCells): boolean {
  return cells.some(row => FIELDS.some(field => row[field] !== undefined));
}

/** Frozen #76 contract mount; the legacy `/api/sessions` mount is not used by recorders. */
const SESSIONS_BASE = '/api/readings/sessions';

type CreatedSession = {
  id: string; hourSlot: string; deadline: string; snapshotVersion: number;
  recordingStatus: string; syncStatus: string;
};

function createDeviceId(): string {
  const key = 'templog.device-id';
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
    const created = crypto.randomUUID(); localStorage.setItem(key, created); return created;
  } catch { return crypto.randomUUID(); }
}
function fieldIndex(field: ReadingField): number {
  return FIELDS.indexOf(field);
}

function cellAt(index: number): FocusedCell {
  const bounded = Math.max(0, Math.min(ROW_COUNT * FIELDS.length - 1, index));
  return { row: Math.floor(bounded / FIELDS.length), field: FIELDS[bounded % FIELDS.length] };
}

type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

export function ReadingForm({ requireKeyVerification = false }: { requireKeyVerification?: boolean }) {
  const [deviceId] = React.useState(createDeviceId);
  const [localStore] = React.useState<LocalSessionStore | null>(() => {
    try { return createBrowserLocalSessionStore(); } catch { return null; }
  });
  const [loaded, setLoaded] = React.useState(false);
  const [storageUnsupported, setStorageUnsupported] = React.useState(false);
  const [localState, setLocalState] = React.useState<LocalSessionState | null>(null);
  const localStateRef = React.useRef<LocalSessionState | null>(null);
  const [resumedAtLoad, setResumedAtLoad] = React.useState(false);
  const [starting, setStarting] = React.useState(false);
  const [nowTick, setNowTick] = React.useState(() => Date.now());
  const queueRef = React.useRef<Promise<void>>(Promise.resolve());
  const syncLatestRef = React.useRef<() => Promise<void>>(async () => undefined);
  const syncTimerRef = React.useRef<number | undefined>(undefined);
  const fallbackCells = React.useMemo(emptyCells, []);
  const cells: LocalCells = localState?.cells ?? fallbackCells;
  const finishRequested = localState?.finishRequested ?? false;
  const pastDeadline = !!localState && nowTick >= Date.parse(localState.deadline);

  function applyLocalState(next: LocalSessionState | null) {
    localStateRef.current = next;
    setLocalState(next);
  }

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const run = queueRef.current.then(operation, operation);
    queueRef.current = run.then(() => undefined, () => undefined);
    return run;
  }
  const [focused, setFocused] = React.useState<FocusedCell>({ row: 0, field: 'temp' });
  const [value, setValue] = React.useState('');
  const [negative, setNegative] = React.useState(true);
  const [skipProduct, setSkipProduct] = React.useState(false);
  const [status, setStatus] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [adminPublicKey, setAdminPublicKey] = React.useState('');
  const [keyFingerprint, setKeyFingerprint] = React.useState('');
  const [fingerprintEntry, setFingerprintEntry] = React.useState('');
  const [keyTrustStatus, setKeyTrustStatus] = React.useState<KeyTrustStatus>(
    requireKeyVerification ? 'loading' : 'trusted',
  );
  const [keyTrustMessage, setKeyTrustMessage] = React.useState('');

  React.useEffect(() => {
    if (!requireKeyVerification) return;
    let active = true;
    void (async () => {
      try {
        const token = await getApiToken();
        if (!token) throw new Error('Sign-in is required to verify the manager key.');
        const response = await fetch('/api/readings/public-key', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        const result = await response.json() as { publicKeyPem?: string; error?: string };
        if (!response.ok || !result.publicKeyPem) {
          throw new Error(result.error ?? 'The manager encryption key is not available.');
        }
        const fingerprint = await getPublicKeyFingerprint(result.publicKeyPem);
        if (!active) return;
        setAdminPublicKey(result.publicKeyPem);
        setKeyFingerprint(fingerprint);
        const pinnedFingerprint = localStorage.getItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY);
        if (pinnedFingerprint) {
          if (normalizeFingerprint(pinnedFingerprint) === normalizeFingerprint(fingerprint)) {
            setKeyTrustStatus('trusted');
            setKeyTrustMessage('This device has already verified the manager public key.');
          } else {
            setKeyTrustStatus('changed');
            setKeyTrustMessage('The downloaded key differs from the key previously trusted on this device. Stop and confirm the new fingerprint with the manager before continuing.');
          }
        } else {
          setKeyTrustStatus('unverified');
          setKeyTrustMessage('Compare this fingerprint with the one shown on the manager dashboard before trusting this device.');
        }
      } catch (error) {
        if (!active) return;
        setKeyTrustStatus('error');
        setKeyTrustMessage(error instanceof Error ? error.message : 'Could not verify the manager public key.');
      }
    })();
    return () => { active = false; };
  }, [requireKeyVerification]);

  function verifyAdminPublicKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = normalizeFingerprint(fingerprintEntry);
    if (entered.length !== 64 || entered !== normalizeFingerprint(keyFingerprint)) {
      setKeyTrustMessage('The fingerprints do not match. Check the value on the manager dashboard and try again.');
      return;
    }
    try {
      localStorage.setItem(ADMIN_PUBLIC_KEY_FINGERPRINT_STORAGE_KEY, entered);
      setKeyTrustStatus('trusted');
      setKeyTrustMessage('Manager public key verified and saved on this device.');
      setFingerprintEntry('');
    } catch {
      setKeyTrustStatus('error');
      setKeyTrustMessage('This browser could not save the verified fingerprint. Enable site storage before recording.');
    }
  }

  React.useEffect(() => {
    let active = true;
    void (async () => {
      const store = localStore;
      if (!store) { setLoaded(true); return; }
      // Registration feature test: IndexedDB + WebCrypto + non-exportable
      // CryptoKey persistence. Failure means the update-browser path below;
      // there is no plaintext or exportable-key fallback.
      if (!(await probeBrowserLocalSessionStorage())) {
        if (active) { setStorageUnsupported(true); setLoaded(true); }
        return;
      }
      if (!active) return;
      let existing: LocalSessionState | null = null;
      try { existing = await store.load(deviceId); }
      catch { if (active) setStatus('The saved session on this phone could not be read.'); }
      if (!active) return;
      if (existing) {
        applyLocalState(existing);
        setResumedAtLoad(true);
        try {
          const token = await getApiToken();
          if (token) {
            const response = await fetch(SESSIONS_BASE + '/' + existing.sessionId + '/state?deviceId=' + encodeURIComponent(deviceId), {
              headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
            });
            const result = await response.json() as { session?: CreatedSession; error?: string; code?: string } & CreatedSession;
            const serverSession = serverSessionOf(result) as CreatedSession | undefined;
            if (response.ok && serverSession?.recordingStatus === 'finalized' && serverSession.syncStatus === 'complete') {
              await store.clear(deviceId);
              if (!active) return;
              applyLocalState(null);
              setResumedAtLoad(false);
              setStatus('Session finished and uploaded.');
            } else if (response.ok && serverSession?.recordingStatus === 'finalized' && serverSession.syncStatus === 'pending') {
              const next = { ...existing, finishRequested: true };
              applyLocalState(next);
              await store.save(deviceId, next);
              if (active) setStatus('This session was finalized on the server. Uploading the readings recorded in time.');
            } else if (!response.ok && isRevokedStatus(response.status)) {
              if (active) setStatus(REVOKED_SIGN_IN_MESSAGE);
            } else if (!response.ok && response.status === 403) {
              if (active) setStatus('This session belongs to another device. Continue on that device; its readings cannot be recovered here.');
            }
          }
        } catch { /* Reconciliation retries on the next sync. */ }
        if (!active) return;
        if (localStateRef.current?.finishRequested) {
          setStatus('Finish is saved on this phone and will upload when connection or sign-in returns.');
        }
      }
      setLoaded(true);
      const current = localStateRef.current;
      if (current && (current.finishRequested || current.pendingEnvelope || current.snapshotVersion !== current.lastSyncedVersion)) {
        void syncLatestRef.current();
      }
    })();
    return () => { active = false; };
    // localStore and deviceId are stable initial state.
  }, []);

  React.useEffect(() => {
    const retry = () => { void syncLatestRef.current(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') void syncLatestRef.current(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisibility);
    const heartbeat = window.setInterval(() => {
      const state = localStateRef.current;
      if (state && (state.finishRequested || state.pendingEnvelope || state.snapshotVersion !== state.lastSyncedVersion)) void syncLatestRef.current();
    }, 60_000);
    const tick = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(heartbeat);
      window.clearInterval(tick);
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
    // syncLatest reads refs and stable initial state.
  }, []);

  function hasRecordedCells(source: LocalCells = cells): boolean {
    return cellsHaveEntries(source);
  }

  function clearSyncTimer() {
    if (syncTimerRef.current) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = undefined;
    }
  }

  function scheduleSync() {
    clearSyncTimer();
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = undefined;
      void syncLatest();
    }, 2_000);
  }

  async function encryptStateEnvelope(state: LocalSessionState, token: string): Promise<EncryptedSession> {
    const publicKey = await getUploadKey(token);
    // buildSnapshotPayload drops any change recorded at/after the deadline,
    // so post-deadline entries never enter an uploaded snapshot.
    return encryptSession(buildSnapshotPayload(state), publicKey);
  }

  async function ensurePendingEnvelope(state: LocalSessionState, token: string): Promise<LocalSessionState> {
    if (state.pendingEnvelope) return state;
    const envelope = await encryptStateEnvelope(state, token);
    const current = localStateRef.current;
    if (!current || current.snapshotVersion !== state.snapshotVersion || current.pendingEnvelope) return current ?? state;
    const next = { ...current, pendingEnvelope: envelope };
    applyLocalState(next);
    await localStore!.save(deviceId, next);
    return next;
  }

  function syncLatest(): Promise<void> {
    return enqueue(() => syncLatestLocked());
  }

  async function syncLatestLocked(): Promise<void> {
    const store = localStore;
    let state = localStateRef.current;
    if (!store || !state) return;
    if (state.finishRequested) { await attemptFinalizeLocked(); return; }
    if (!state.pendingEnvelope && state.snapshotVersion === state.lastSyncedVersion) return;
    clearSyncTimer();
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to upload this session. Saved readings stay on this phone.');
      state = await ensurePendingEnvelope(state, token);
      const current = localStateRef.current;
      if (!current || current.snapshotVersion !== state.snapshotVersion || !current.pendingEnvelope) return;
      const envelope = current.pendingEnvelope;
      // Frozen #76 draft upload. `wrappedKey` rides along so the manager can
      // unwrap this snapshot's fresh session key; the server also accepts
      // the legacy nested envelope, but recorders use the frozen shape.
      const response = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/draft', {
        method: 'PUT', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          deviceId, snapshotVersion: state.snapshotVersion,
          ciphertext: envelope.ciphertext, iv: envelope.iv, wrappedKey: envelope.wrappedKey,
        }),
      });
      const result = await response.json() as SessionAckBody & { error?: string };
      if (!response.ok) {
        throw httpSyncError(response.status, conflictMessage(result.code, result.error ?? 'Could not sync the encrypted session draft.'), 'Could not sync the encrypted session draft.');
      }
      if (!draftAckAccepted(result)) throw new Error('The server has not confirmed this draft upload.');
      const latest = localStateRef.current;
      if (latest && latest.snapshotVersion === state.snapshotVersion) {
        // A draft ack alone never deletes local data. If the server already
        // finalized this session (deadline), queue the finalize handshake so
        // the next sync confirms completion before anything is deleted.
        const serverFinalized = result.recordingStatus === 'finalized';
        const acked = {
          ...latest, lastSyncedVersion: state.snapshotVersion, syncedEnvelope: envelope, pendingEnvelope: null,
          finishRequested: latest.finishRequested || serverFinalized,
        };
        applyLocalState(acked);
        await store.save(deviceId, acked);
        if (serverFinalized && !latest.finishRequested) {
          setStatus('This session was finalized on the server. Uploading the readings recorded in time.');
          await attemptFinalizeLocked();
        }
      }
    } catch (error) {
      if (localStateRef.current && !localStateRef.current.finishRequested) {
        setStatus(error instanceof Error ? error.message : 'Could not sync the encrypted session draft.');
      }
    }
  }

  syncLatestRef.current = syncLatest;

  React.useEffect(() => {
    if (keyTrustStatus !== 'trusted') return;
    const state = localStateRef.current;
    if (state && (state.finishRequested || state.pendingEnvelope || state.snapshotVersion !== state.lastSyncedVersion)) {
      void syncLatestRef.current();
    }
  }, [keyTrustStatus]);

  async function attemptFinalizeLocked(): Promise<void> {
    const store = localStore;
    let state = localStateRef.current;
    if (!store || !state || !state.finishRequested) return;
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to finish this session.');
      // Frozen #76 sequence: finalize (carrying any outstanding snapshot),
      // then sync-complete. Finalize alone leaves sync pending, so the
      // encrypted local copy is deleted only after the sync-complete ack.
      const finalizeBody: Record<string, unknown> = { deviceId };
      if (state.snapshotVersion > 0) {
        let envelope = state.pendingEnvelope;
        if (!envelope && state.snapshotVersion === state.lastSyncedVersion && state.syncedEnvelope) {
          envelope = state.syncedEnvelope;
        }
        if (!envelope) {
          state = await ensurePendingEnvelope(state, token);
          const current = localStateRef.current;
          if (!current || current.snapshotVersion !== state.snapshotVersion || !current.pendingEnvelope) return;
          state = current;
          envelope = current.pendingEnvelope;
        }
        finalizeBody.snapshotVersion = state.snapshotVersion;
        finalizeBody.ciphertext = envelope.ciphertext;
        finalizeBody.iv = envelope.iv;
        finalizeBody.wrappedKey = envelope.wrappedKey;
      }
      const response = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/finalize', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(finalizeBody),
      });
      const result = await response.json() as SessionAckBody & { error?: string };
      if (!response.ok) {
        throw httpSyncError(response.status, conflictMessage(result.code, result.error ?? 'Could not finish this session.'), 'Could not finish this session.');
      }
      if (!finalizeAckAccepted(result)) {
        throw new Error('The server has not confirmed that this session is finalized.');
      }
      if (!syncCompleteAckAccepted(result)) {
        const completeResponse = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/sync-complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ deviceId }),
        });
        const completeResult = await completeResponse.json() as SessionAckBody & { error?: string };
        if (!completeResponse.ok) {
          throw httpSyncError(completeResponse.status, conflictMessage(completeResult.code, completeResult.error ?? 'Could not confirm the upload.'), 'Could not confirm the upload.');
        }
        if (!syncCompleteAckAccepted(completeResult)) {
          throw new Error('The server has not confirmed that this session is fully uploaded.');
        }
      }
      clearSyncTimer();
      await store.clear(deviceId);
      applyLocalState(null);
      setResumedAtLoad(false);
      setValue('');
      setFocused({ row: 0, field: 'temp' });
      setStatus('Session finished and uploaded.');
    } catch (error) {
      const current = localStateRef.current;
      if (current?.finishRequested) {
        const status = (error as unknown as { status?: number }).status;
        setStatus(
          status !== undefined && isRevokedStatus(status)
            ? REVOKED_SIGN_IN_MESSAGE
            : 'Finish is saved on this phone and will upload when connection or sign-in returns.',
        );
      }
    }
  }

  async function finishSession() {
    const store = localStore;
    const state = localStateRef.current;
    if (!store || !state || saving || state.finishRequested || !cellsHaveEntries(state.cells)) return;
    const next = { ...state, finishRequested: true };
    setSaving(true);
    setStatus('');
    try {
      await enqueue(() => store.save(deviceId, next));
    } catch {
      setStatus('This browser could not save the finished state on this phone.');
      setSaving(false);
      return;
    }
    applyLocalState(next);
    clearSyncTimer();
    await syncLatest();
    setSaving(false);
  }

  async function startSession(previousHour: boolean) {
    const store = localStore;
    if (!store || starting || localStateRef.current) return;
    setStarting(true);
    setStatus('');
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to start a session.');
      // Online creation handshake: the server assigns the session id, the
      // authoritative UTC hour slot, and the deadline. No client UUID or
      // device-clock slot is ever sent.
      const response = await fetch(SESSIONS_BASE + '/create', {
        method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ deviceId, previousHour }),
      });
      const result = await response.json() as { session?: CreatedSession; resumed?: boolean; error?: string; code?: string } & CreatedSession;
      const created = serverSessionOf(result) as CreatedSession | undefined;
      if (!response.ok || !created?.id || !created.hourSlot || !created.deadline) {
        throw httpSyncError(
          response.status,
          conflictMessage(result.code, result.error ?? 'Could not start the session.'),
          'Could not start the session.',
        );
      }
      if (created.recordingStatus === 'finalized') {
        throw new Error(conflictMessage('slot-finalized', 'This hour slot has already been finalized.'));
      }
      if (result.resumed && created.snapshotVersion > 0) {
        // A resumed draft that already carries readings belongs to the
        // prior device's encrypted local snapshot, which this device cannot
        // decrypt. Surface that honestly instead of silently replacing the
        // server draft with an empty local session.
        throw new Error('This hour already has readings recorded on another device that cannot be recovered here. Continue on that device.');
      }
      const state: LocalSessionState = {
        version: 1, sessionId: created.id, deviceId,
        hourSlot: created.hourSlot, deadline: created.deadline,
        cells: emptyCells(), snapshotVersion: 0, lastSyncedVersion: created.snapshotVersion ?? 0,
        finishRequested: false, pendingEnvelope: null, syncedEnvelope: null,
      };
      await enqueue(() => store.save(deviceId, state));
      if (localStateRef.current) return;
      applyLocalState(state);
      setResumedAtLoad(false);
      setStatus('Session started for ' + new Date(state.hourSlot).toLocaleString() + '.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not start the session.');
    } finally { setStarting(false); }
  }

  function editableNow(): boolean {
    const state = localStateRef.current;
    if (!localStore || storageUnsupported) {
      setStatus('This browser cannot encrypt local session data. Update your browser to continue.');
      return false;
    }
    if (!state) return false;
    if (state.finishRequested) {
      setStatus('This session is finished on this phone and waiting to upload.');
      return false;
    }
    if (Date.now() >= Date.parse(state.deadline)) {
      setStatus('This session reached its two-hour deadline. Finish to upload the readings recorded in time.');
      return false;
    }
    return true;
  }

  async function commitCells(nextCells: LocalCells): Promise<boolean> {
    const store = localStore;
    const state = localStateRef.current;
    if (!store || !state || state.finishRequested) return false;
    if (Date.now() >= Date.parse(state.deadline)) return false;
    const next: LocalSessionState = {
      ...state, cells: nextCells, snapshotVersion: state.snapshotVersion + 1, pendingEnvelope: null,
    };
    try {
      await enqueue(() => store.save(deviceId, next));
    } catch {
      setStatus('This browser could not save this reading on this phone.');
      return false;
    }
    applyLocalState(next);
    setValue('');
    scheduleSync();
    return true;
  }

  // Voice entry (#19): refs mirror the latest focus and toggles so async
  // recognizer callbacks never act on stale render state. The controller
  // itself lives in voice-entry.ts; this form only supplies save/reject.
  const focusedRef = React.useRef(focused);
  const negativeRef = React.useRef(negative);
  const skipProductRef = React.useRef(skipProduct);
  const voiceQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const voiceStopRef = React.useRef<() => Promise<void>>(async () => undefined);
  const voiceRejectTimerRef = React.useRef<number | undefined>(undefined);
  const [voiceFlash, setVoiceFlash] = React.useState(false);
  const [voiceRejectCount, setVoiceRejectCount] = React.useState(0);
  React.useEffect(() => { focusedRef.current = focused; }, [focused]);
  React.useEffect(() => { negativeRef.current = negative; }, [negative]);
  React.useEffect(() => { skipProductRef.current = skipProduct; }, [skipProduct]);
  React.useEffect(() => () => {
    if (voiceRejectTimerRef.current) window.clearTimeout(voiceRejectTimerRef.current);
  }, []);

  function saveVoiceNumber(value: number): Promise<void> {
    const run = async () => {
      if (!editableNow()) { void voiceStopRef.current(); return; }
      const state = localStateRef.current;
      if (!state) return;
      const applied = applyVoiceNumber({
        cells: state.cells,
        focused: focusedRef.current,
        value,
        skipProduct: skipProductRef.current,
        recordedAt: new Date().toISOString(),
        rowCount: ROW_COUNT,
      });
      if (await commitCells(applied.cells)) {
        focusedRef.current = applied.nextFocus;
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    };
    const queued = voiceQueueRef.current.then(run, run);
    voiceQueueRef.current = queued.then(() => undefined, () => undefined);
    return queued;
  }

  function handleVoiceReject() {
    playRejectSound();
    setVoiceRejectCount((count) => count + 1);
    setVoiceFlash(true);
    setStatus("Didn't recognize that number. Try again.");
    if (voiceRejectTimerRef.current) window.clearTimeout(voiceRejectTimerRef.current);
    voiceRejectTimerRef.current = window.setTimeout(() => setVoiceFlash(false), 900);
  }

  const voice = useVoiceEntry(
    { onNumber: (value) => saveVoiceNumber(value), onReject: handleVoiceReject, getNegativeOn: () => negativeRef.current },
    { testMode: import.meta.env.DEV },
  );
  voiceStopRef.current = voice.stop;

  // Test seam only (dev builds): typed word sequences in place of the mic.
  React.useEffect(() => {
    if (!import.meta.env.DEV) return;
    const testWindow = window as unknown as {
      __templogVoiceTest?: {
        start: () => Promise<void>; stop: () => Promise<void>;
        injectWords: (words: string) => boolean; isListening: () => boolean;
      };
    };
    testWindow.__templogVoiceTest = {
      start: () => voice.start({ typedTestMode: true }),
      stop: () => voice.stop(),
      injectWords: (words: string) => voice.injectWords(words),
      isListening: () => voice.listening,
    };
    return () => { delete testWindow.__templogVoiceTest; };
  }, [voice, voice.listening]);

  function focusCell(next: FocusedCell) {
    focusedRef.current = next;
    const recorded = cells[next.row][next.field];
    setFocused(next);
    setValue(recorded?.state === 'value' ? String(Math.abs(recorded.value)) : '');
    if (recorded?.state === 'value') setNegative(recorded.value < 0);
    setStatus('');
  }

  function moveFocus(rowDelta: number, fieldDelta: number) {
    const index = focused.row * FIELDS.length + fieldIndex(focused.field);
    focusCell(cellAt(index + rowDelta * FIELDS.length + fieldDelta));
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (saving || finishRequested) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    };
    const movement = moves[event.key];
    if (movement) {
      event.preventDefault();
      moveFocus(...movement);
    }
  }

  function enterDigit(digit: string) {
    setValue((current) => digit === '.' && current.includes('.') ? current : current + digit);
    setStatus('');
  }

  async function getUploadKey(token: string): Promise<string> {
    if (requireKeyVerification) {
      if (keyTrustStatus !== 'trusted' || !adminPublicKey) throw new Error('Verify the manager public key fingerprint before recording.');
      return adminPublicKey;
    }
    if (cachedAdminPublicKey) return cachedAdminPublicKey;
    const response = await fetch('/api/readings/public-key', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    const result = await response.json() as { publicKeyPem?: string; error?: string };
    if (!response.ok || !result.publicKeyPem) throw new Error(result.error ?? 'The manager encryption key is not available.');
    cachedAdminPublicKey = result.publicKeyPem; return result.publicKeyPem;
  }

  async function markProductEmpty() {
    const cell = focused;
    if (cell.field !== 'product' || saving || !editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const nextCells = cells.map((row, rowIndex) => rowIndex === cell.row
        ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt: new Date().toISOString() }) } : row);
      if (await commitCells(nextCells)) {
        if (cell.row < ROW_COUNT - 1) { setFocused({ row: cell.row + 1, field: 'temp' }); setStatus('Product saved on this phone. Next row selected.'); }
        else setStatus('Product saved on this phone. All 50 rows are complete.');
      }
    } finally { setSaving(false); }
  }

  async function saveReading() {
    const cell = focused, entered = value.trim(), reading = Number(entered) * (negative ? -1 : 1);
    if (!entered || !Number.isFinite(reading)) { setStatus('Enter a valid temperature.'); return; }
    if (saving || !editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const now = new Date().toISOString();
      let nextCells = cells.map((row, rowIndex) => rowIndex === cell.row
        ? { ...row, [cell.field]: changedCell(row[cell.field], { state: 'value', value: reading, recordedAt: now }) } : row);
      const index = cell.row * FIELDS.length + fieldIndex(cell.field);
      const productCell: FocusedCell = { row: cell.row, field: 'product' };
      if (skipProduct && cell.field === 'temp') {
        nextCells = nextCells.map((row, rowIndex) => rowIndex === cell.row
          ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt: now }) } : row);
      }
      if (await commitCells(nextCells)) {
        if (skipProduct && cell.field === 'temp') {
          if (cell.row < ROW_COUNT - 1) { setFocused({ row: cell.row + 1, field: 'temp' }); setStatus('Temperature saved on this phone, product marked empty. Next row selected.'); }
          else { setFocused(productCell); setStatus('Temperature saved on this phone, product marked empty. All 50 rows are complete.'); }
        } else if (index < ROW_COUNT * FIELDS.length - 1) { setFocused(cellAt(index + 1)); setStatus('Reading saved on this phone. Next cell selected.'); }
        else setStatus('Reading saved on this phone. All 50 rows are complete.');
      }
    } finally { setSaving(false); }
  }

  const entryClosed = finishRequested || pastDeadline;

  React.useEffect(() => {
    if (entryClosed && voice.listening) void voice.stop();
  }, [entryClosed, voice.listening, voice.stop]);

  return (
    <section className="recorder" aria-labelledby="reading-title" onKeyDown={handleKeyDown}>
      <h2 id="reading-title">{finishRequested ? 'Finish queued' : resumedAtLoad && localState ? 'Resume session' : 'Record a session'}</h2>
      {loaded && localStore && !finishRequested && requireKeyVerification && (
        <section className="key-verification" aria-label="Admin public key verification">
          <h3>Verify manager encryption key</h3>
          {keyFingerprint && (
            <>
              <p>Compare this SHA-256 fingerprint with the value shown on the manager dashboard. Only continue when every character matches.</p>
              <code aria-label="Downloaded admin public key fingerprint">{keyFingerprint}</code>
            </>
          )}
          {keyTrustStatus === 'changed' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'error' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'trusted' ? (
            <p role="status">{keyTrustMessage}</p>
          ) : keyTrustStatus !== 'error' && keyFingerprint ? (
            <form onSubmit={verifyAdminPublicKey}>
              <label htmlFor="admin-public-key-fingerprint">Fingerprint shown on manager dashboard</label>
              <input id="admin-public-key-fingerprint" autoComplete="off" spellCheck={false}
                value={fingerprintEntry} onChange={(event) => setFingerprintEntry(event.target.value)} required />
              <button type="submit">{keyTrustStatus === 'changed' ? 'Verify changed key' : 'Verify fingerprint'}</button>
              {keyTrustStatus === 'unverified' && keyTrustMessage && <p role="status">{keyTrustMessage}</p>}
            </form>
          ) : keyTrustStatus === 'loading' ? (
            <p role="status">Loading manager public key…</p>
          ) : null}
        </section>
      )}
      {!loaded ? (
        <p role="status">Loading saved session…</p>
      ) : !localStore || storageUnsupported ? (
        <section className="session-start" aria-label="Session start unavailable">
          <p role="alert">This browser cannot encrypt local session data. Update your browser to continue. Recording is unavailable without encrypted local storage.</p>
        </section>
      ) : !localState ? (
        <section className="session-start" aria-label="Start a session">
          <p>Choose the hour when this session starts. The server assigns the hour slot when you start.</p>
          <div className="session-toolbar">
            <button type="button" disabled={starting} onClick={() => void startSession(false)}>
              {starting ? 'Starting…' : 'Start session'}
            </button>
            <button type="button" disabled={starting} onClick={() => void startSession(true)}>
              Use previous hour
            </button>
          </div>
          {status && <p role="status">{status}</p>}
        </section>
      ) : finishRequested ? (
        <section className="finish-pending" aria-label="Finish queued">
          <p>This session is finished on this phone. Its encrypted copy stays here until the server confirms the upload.</p>
          <button type="button" disabled={saving} onClick={() => { setSaving(true); void syncLatest().finally(() => setSaving(false)); }}>
            Retry upload
          </button>
          {status && <p role="status">{status}</p>}
        </section>
      ) : (
        <>
      <div className="session-toolbar" aria-label="Session controls">
        <p>Hour: <time dateTime={localState.hourSlot}>{new Date(localState.hourSlot).toLocaleString()}</time></p>
        <button type="button" disabled={saving || !hasRecordedCells()} onClick={() => void finishSession()}>
          {saving ? 'Saving…' : 'Finish'}
        </button>
      </div>
      {pastDeadline && (
        <p role="status">This session reached its two-hour deadline. Finish to upload the readings recorded in time.</p>
      )}
      <div className="recorder-table-wrap">
        <table className="recorder-table" aria-label="50 numbered temperature rows">
          <thead>
            <tr><th scope="col">#</th><th scope="col">Temp</th><th scope="col">Product</th></tr>
          </thead>
          <tbody>
            {cells.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th scope="row">{rowIndex + 1}</th>
                {FIELDS.map((field) => {
                  const selected = focused.row === rowIndex && focused.field === field;
                  const recorded = row[field];
                  return (
                    <td key={field}>
                      <button
                        type="button"
                        disabled={saving || entryClosed}
                        className={'recorder-cell' + (selected ? ' is-focused' : '') + (selected && voiceFlash ? ' is-voice-rejected' : '')}
                        aria-label={'Row ' + (rowIndex + 1) + ' ' + (field === 'temp' ? 'temperature' : 'product') + (recorded?.state === 'value' ? ': ' + recorded.value + ' degrees' : recorded?.state === 'empty' ? ': empty' : ': not recorded')}
                        aria-pressed={selected}
                        onClick={() => focusCell({ row: rowIndex, field })}
                      >
                        {recorded?.state === 'value' ? recorded.value.toFixed(1) + '°' : recorded?.state === 'empty' ? 'Empty' : '—'}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="recorder-controls" aria-label="Reading controls">
        <p className="focused-cell">{'Row ' + (focused.row + 1) + ' · ' + (focused.field === 'temp' ? 'Temp' : 'Product')}</p>
        <button type="button"
          className={'voice-entry' + (voice.listening ? ' is-listening' : '') + (voiceFlash ? ' is-rejected' : '')}
          aria-pressed={voice.listening}
          aria-label={voice.listening ? 'Stop voice entry' : 'Start voice entry'}
          data-voice-listening={voice.listening ? 'true' : 'false'}
          data-voice-reject-count={voiceRejectCount}
          disabled={entryClosed || (!voice.supported && !voice.testMode && !voice.listening)}
          onClick={() => void (voice.listening ? voice.stop() : voice.start())}>
          {voice.listening ? 'Stop voice entry' : 'Start voice entry'}
        </button>
        {!voice.supported && !voice.testMode && !voice.listening && (
          <p className="voice-hint">On-device voice entry is unavailable in this browser. You can still tap cells and use the numpad.</p>
        )}
        {voice.error && <p role="alert" className="voice-error">{voice.error}</p>}
        <output className="numpad-display" aria-label="Temperature entry">{value || '0.0'}</output>
        <button type="button" className="sign-toggle" disabled={saving || entryClosed} aria-pressed={negative} onClick={() => setNegative((current) => !current)}>
          {'Negative: ' + (negative ? 'On' : 'Off')}
        </button>
        <button type="button" className="sign-toggle" disabled={saving || entryClosed} aria-pressed={skipProduct} onClick={() => setSkipProduct((current) => !current)}>
          {'Skip product: ' + (skipProduct ? 'On' : 'Off')}
        </button>
        <div className="numpad" aria-label="Number pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((key) => (
            <button key={key} type="button" disabled={saving || entryClosed} aria-label={key === '⌫' ? 'Backspace' : key}
              onClick={() => key === '⌫' ? setValue((current) => current.slice(0, -1)) : enterDigit(key)}>
              {key}
            </button>
          ))}
        </div>
        <div className="recorder-actions">
          {skipProduct && focused.field === 'product' && (
            <button type="button" disabled={saving || entryClosed || (requireKeyVerification && keyTrustStatus !== 'trusted')}
              onClick={() => void markProductEmpty()}>Mark empty & next</button>
          )}
          <button type="button" disabled={saving || entryClosed} onClick={() => moveFocus(0, -1)} aria-label="Previous cell">←</button>
          <button type="button" disabled={saving || entryClosed} onClick={() => moveFocus(-1, 0)} aria-label="Previous row">↑</button>
          <button type="button" disabled={saving || entryClosed} onClick={() => moveFocus(1, 0)} aria-label="Next row">↓</button>
          <button type="button" disabled={saving || entryClosed} onClick={() => moveFocus(0, 1)} aria-label="Next cell">→</button>
          <button type="button" disabled={saving || entryClosed} onClick={() => setValue('')}>Clear</button>
          <button type="button" disabled={saving || entryClosed || (requireKeyVerification && keyTrustStatus !== 'trusted')}
            onClick={() => void saveReading()}>{saving ? 'Saving…' : 'Save & next'}</button>
        </div>
        <p role="status">{status}</p>
      </div>
        </>
      )}
    </section>
  );
}
