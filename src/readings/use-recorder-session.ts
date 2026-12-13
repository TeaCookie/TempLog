import { useEffect, useMemo, useRef, useState } from 'react';
import { getApiToken } from '../auth';
import { encryptSession, type EncryptedSession, type SessionKeyRecipient } from './session-crypto';
import {
  buildSnapshotPayload,
  commitLocalCells,
  createBrowserLocalSessionStore,
  probeBrowserLocalSessionStorage,
  queueLocalFinish,
  type LocalCells,
  type LocalSessionState,
  type LocalSessionStore,
} from './local-session-store';
import {
  conflictMessage,
  draftAckAccepted,
  entryAllowed,
  finalizeAckAccepted,
  httpSyncError,
  isEntryClosedAtDeadline,
  isRevokedStatus,
  reconnectFinalizationAction,
  isSyncConflictCode,
  REVOKED_SIGN_IN_MESSAGE,
  serverFinalized,
  serverSessionOf,
  SYNC_DEBOUNCE_MS,
  SYNC_HEARTBEAT_MS,
  syncCompleteAckAccepted,
  syncDue,
  type SessionAckBody,
} from './session-sync';
import { commitDecision, entryBlockMessage, needsSync, reconcileLoadedSession } from './recorder-session-state';
import { cellsHaveEntries, emptyCells } from './reading-cells';
import type { KeyTrustStatus } from './use-admin-key-trust';

/**
 * Recorder session lifecycle + persistence/synchronization (issue #68
 * extraction from ReadingForm). This hook owns everything behind the
 * encrypted local snapshot architecture (#67) and the frozen #76 server
 * contract: loading/resuming the encrypted local session, reconciling it
 * with the server, online creation, local-first commits, debounced draft
 * sync, durable (queued offline) Finish, and the wipe that happens only
 * after finalization + sync-complete acknowledgements. It never touches
 * entry-control presentation state; the two entry resets the old inline
 * code performed (clearing the numpad draft on commit, resetting focus
 * after a completed Finish) arrive through `callbacksRef`.
 */

/** Frozen #76 contract mount; the legacy `/api/sessions` mount is not used by recorders. */
const SESSIONS_BASE = '/api/readings/sessions';

export type CreatedSession = {
  id: string; hourSlot: string; deadline: string; snapshotVersion: number;
  recordingStatus: string; syncStatus: string;
};

export interface RecorderSessionCallbacks {
  /** Clear the manual numpad draft after a successful local commit. */
  onCommitted?: () => void;
  /** Reset entry focus/draft after a Finish wipe completed. */
  onSessionCleared?: () => void;
}

function createDeviceId(): string {
  const key = 'templog.device-id';
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
    const created = crypto.randomUUID(); localStorage.setItem(key, created); return created;
  } catch { return crypto.randomUUID(); }
}

export function useRecorderSession(options: {
  getUploadRecipients: (token: string) => Promise<SessionKeyRecipient[]>;
  keyTrustStatus: KeyTrustStatus;
  callbacksRef: { current: RecorderSessionCallbacks | undefined };
}) {
  const { getUploadRecipients, keyTrustStatus, callbacksRef } = options;
  const [deviceId] = useState(createDeviceId);
  const [localStore] = useState<LocalSessionStore | null>(() => {
    try { return createBrowserLocalSessionStore(); } catch { return null; }
  });
  const [loaded, setLoaded] = useState(false);
  const [storageUnsupported, setStorageUnsupported] = useState(false);
  const [localState, setLocalState] = useState<LocalSessionState | null>(null);
  const localStateRef = useRef<LocalSessionState | null>(null);
  const [resumedAtLoad, setResumedAtLoad] = useState(false);
  const [starting, setStarting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const syncLatestRef = useRef<() => Promise<void>>(async () => undefined);
  const syncTimerRef = useRef<number | undefined>(undefined);
  const fallbackCells = useMemo(emptyCells, []);
  const cells: LocalCells = localState?.cells ?? fallbackCells;
  const finishRequested = localState?.finishRequested ?? false;
  const pastDeadline = !!localState && isEntryClosedAtDeadline(localState.deadline, nowTick);

  function applyLocalState(next: LocalSessionState | null) {
    localStateRef.current = next;
    setLocalState(next);
  }

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const run = queueRef.current.then(operation, operation);
    queueRef.current = run.then(() => undefined, () => undefined);
    return run;
  }

  useEffect(() => {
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
            const outcome = reconcileLoadedSession(response.ok ? serverSession : null, response.ok ? undefined : response.status);
            if (outcome.action === 'clear-local') {
              await store.clear(deviceId);
              if (!active) return;
              applyLocalState(null);
              setResumedAtLoad(false);
              setStatus(outcome.status);
            } else if (outcome.action === 'queue-finish') {
              const next = queueLocalFinish(existing);
              applyLocalState(next);
              await store.save(deviceId, next);
              if (active) setStatus(outcome.status);
            } else if (outcome.action !== 'keep') {
              if (active) setStatus(outcome.status);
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
      if (syncDue('reconnect', needsSync(current))) {
        void syncLatestRef.current();
      }
    })();
    return () => { active = false; };
    // localStore and deviceId are stable initial state.
  }, []);

  useEffect(() => {
    const retry = () => { void syncLatestRef.current(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') void syncLatestRef.current(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisibility);
    const heartbeat = window.setInterval(() => {
      if (syncDue('heartbeat', needsSync(localStateRef.current))) void syncLatestRef.current();
    }, SYNC_HEARTBEAT_MS);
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
    }, SYNC_DEBOUNCE_MS);
  }

  async function encryptStateEnvelope(state: LocalSessionState, token: string): Promise<EncryptedSession> {
    const recipients = await getUploadRecipients(token);
    // buildSnapshotPayload drops any change recorded at/after the deadline,
    // so post-deadline entries never enter an uploaded snapshot.
    return encryptSession(buildSnapshotPayload(state), recipients);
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

  /**
   * Pause sync for a version the server rejected as stale/conflicting:
   * re-uploading the identical snapshot can never succeed, so heartbeat
   * retries stop until a new commit bumps the version. Local readings
   * stay on this phone.
   */
  async function blockVersionSync(version: number, message: string) {
    const latest = localStateRef.current;
    if (latest && latest.snapshotVersion === version) {
      const blocked = { ...latest, pendingEnvelope: null, syncBlockedVersion: version };
      applyLocalState(blocked);
      try { await localStore!.save(deviceId, blocked); } catch { /* The in-memory block still pauses retries. */ }
    }
    setStatus(message);
  }

  function syncLatest(): Promise<void> {
    return enqueue(() => syncLatestLocked());
  }

  async function syncLatestLocked(): Promise<void> {
    const store = localStore;
    let state = localStateRef.current;
    if (!store || !state) return;
    if (state.finishRequested) { await attemptFinalizeLocked(); return; }
    if (state.snapshotVersion === state.syncBlockedVersion) return;
    if (!state.pendingEnvelope && state.snapshotVersion === state.lastSyncedVersion) {
      // Nothing to upload, but a reconnect must still learn whether the
      // server finalized this session at the deadline (#22): entry closes
      // and any in-window readings held only locally upload via Finish.
      await reconcileFinalizationLocked();
      return;
    }
    clearSyncTimer();
    try {
      const token = await getApiToken();
      if (!token) throw new Error('Sign-in is required to upload this session. Saved readings stay on this phone.');
      state = await ensurePendingEnvelope(state, token);
      const current = localStateRef.current;
      if (!current || current.snapshotVersion !== state.snapshotVersion || !current.pendingEnvelope) return;
      const envelope = current.pendingEnvelope;
      // Frozen #76 draft upload carrying the nested envelope (v2 wraps for
      // every current manager since #69).
      const response = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/draft', {
        method: 'PUT', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          deviceId, snapshotVersion: state.snapshotVersion, envelope,
        }),
      });
      const result = await response.json() as SessionAckBody & { error?: string };
      if (!response.ok) {
        throw httpSyncError(response.status, conflictMessage(result.code, result.error ?? 'Could not sync the encrypted session draft.'), 'Could not sync the encrypted session draft.', result.code);
      }
      if (!draftAckAccepted(result)) throw new Error('The server has not confirmed this draft upload.');
      const latest = localStateRef.current;
      if (latest && latest.snapshotVersion === state.snapshotVersion) {
        // A draft ack alone never deletes local data. If the server already
        // finalized this session (deadline), queue the finalize handshake so
        // the next sync confirms completion before anything is deleted.
        const learnedFinalized = serverFinalized(result);
        const acked = {
          ...latest, lastSyncedVersion: state.snapshotVersion, syncedEnvelope: envelope, pendingEnvelope: null,
          finishRequested: latest.finishRequested || learnedFinalized,
        };
        applyLocalState(acked);
        await store.save(deviceId, acked);
        if (learnedFinalized && !latest.finishRequested) {
          setStatus('This session was finalized on the server. Uploading the readings recorded in time.');
          await attemptFinalizeLocked();
        }
      }
    } catch (error) {
      const code = (error as unknown as { code?: string }).code;
      if (isSyncConflictCode(code)) {
        await blockVersionSync(state.snapshotVersion, conflictMessage(code, error instanceof Error ? error.message : 'Could not sync the encrypted session draft.'));
      } else if (localStateRef.current && !localStateRef.current.finishRequested) {
        setStatus(error instanceof Error ? error.message : 'Could not sync the encrypted session draft.');
      }
    }
  }

  syncLatestRef.current = syncLatest;

  useEffect(() => {
    if (keyTrustStatus !== 'trusted') return;
    if (syncDue('reconnect', needsSync(localStateRef.current))) {
      void syncLatestRef.current();
    }
  }, [keyTrustStatus]);

  // Reconnect reconciliation (#22): ask the server for the authoritative
  // recording/sync state. Finalized + sync-complete clears the local copy;
  // finalized + sync-pending closes entry (finishRequested blocks commits)
  // and runs the Finish handshake, which uploads the in-window readings
  // still held locally before confirming sync-complete. Any failure (still
  // offline, signed out, another device) leaves local state untouched and
  // retries on the next reconnect or load.
  async function reconcileFinalizationLocked(): Promise<void> {
    const store = localStore;
    const state = localStateRef.current;
    if (!store || !state || state.finishRequested) return;
    try {
      const token = await getApiToken();
      if (!token) return;
      const response = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/state?deviceId=' + encodeURIComponent(deviceId), {
        headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
      });
      if (!response.ok) return;
      const result = await response.json() as { session?: CreatedSession } & CreatedSession;
      const action = reconnectFinalizationAction(serverSessionOf(result) as CreatedSession | undefined);
      if (action === 'clear-local') {
        await store.clear(deviceId);
        applyLocalState(null);
        setResumedAtLoad(false);
        callbacksRef.current?.onSessionCleared?.();
        setStatus('Session finished and uploaded.');
      } else if (action === 'close-and-upload') {
        const latest = localStateRef.current;
        if (!latest || latest.finishRequested) return;
        const next = queueLocalFinish(latest);
        applyLocalState(next);
        await store.save(deviceId, next);
        setStatus('This session was finalized on the server. Uploading the readings recorded in time.');
        await attemptFinalizeLocked();
      }
    } catch { /* Still offline: reconciliation retries on the next reconnect. */ }
  }

  async function attemptFinalizeLocked(): Promise<void> {
    const store = localStore;
    let state = localStateRef.current;
    if (!store || !state || !state.finishRequested) return;
    if (state.snapshotVersion === state.syncBlockedVersion) {
      setStatus('A newer or different copy of this session is already on the server, so this snapshot was not uploaded. Your readings stay saved on this phone.');
      return;
    }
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
        finalizeBody.envelope = envelope;
      }
      const response = await fetch(SESSIONS_BASE + '/' + state.sessionId + '/finalize', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(finalizeBody),
      });
      const result = await response.json() as SessionAckBody & { error?: string };
      if (!response.ok) {
        throw httpSyncError(response.status, conflictMessage(result.code, result.error ?? 'Could not finish this session.'), 'Could not finish this session.', result.code);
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
          throw httpSyncError(completeResponse.status, conflictMessage(completeResult.code, completeResult.error ?? 'Could not confirm the upload.'), 'Could not confirm the upload.', completeResult.code);
        }
        if (!syncCompleteAckAccepted(completeResult)) {
          throw new Error('The server has not confirmed that this session is fully uploaded.');
        }
      }
      clearSyncTimer();
      await store.clear(deviceId);
      applyLocalState(null);
      setResumedAtLoad(false);
      callbacksRef.current?.onSessionCleared?.();
      setStatus('Session finished and uploaded.');
    } catch (error) {
      const code = (error as unknown as { code?: string }).code;
      const current = localStateRef.current;
      if (current && isSyncConflictCode(code)) {
        await blockVersionSync(current.snapshotVersion, conflictMessage(code, error instanceof Error ? error.message : 'Could not finish this session.'));
      } else if (current?.finishRequested) {
        const statusCode = (error as unknown as { status?: number }).status;
        setStatus(
          statusCode !== undefined && isRevokedStatus(statusCode)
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
    const next = queueLocalFinish(state);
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

  function retryUpload() {
    setSaving(true);
    void syncLatest().finally(() => setSaving(false));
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
    const message = entryBlockMessage(state, Date.now());
    if (message) {
      setStatus(message);
      return false;
    }
    return true;
  }

  async function commitCells(nextCells: LocalCells): Promise<boolean> {
    const store = localStore;
    const state = localStateRef.current;
    if (!store || !state) return false;
    if (!entryAllowed({ nowMs: Date.now(), deadline: state.deadline, finishRequested: state.finishRequested })) return false;
    const next: LocalSessionState = commitLocalCells(state, nextCells);
    let committed = false;
    try {
      await enqueue(async () => {
        // Cross-tab guard: another tab may have advanced past this tab's
        // in-memory copy. Adopt the persisted state instead of overwriting
        // it with a stale-based snapshot (which would collide on version).
        let persisted: LocalSessionState | null;
        try { persisted = await store.load(deviceId); }
        catch { persisted = state; }
        const decision = commitDecision(persisted, state);
        if (decision.action === 'adopt-persisted') {
          applyLocalState(decision.state);
          setStatus(decision.status);
          return;
        }
        await store.save(deviceId, next);
        committed = true;
      });
    } catch {
      setStatus('This browser could not save this reading on this phone.');
      return false;
    }
    if (!committed) return false;
    applyLocalState(next);
    callbacksRef.current?.onCommitted?.();
    scheduleSync();
    return true;
  }

  function getLocalState(): LocalSessionState | null {
    return localStateRef.current;
  }

  return {
    getLocalState,
    localStore,
    loaded,
    storageUnsupported,
    localState,
    cells,
    finishRequested,
    pastDeadline,
    resumedAtLoad,
    starting,
    saving,
    setSaving,
    status,
    setStatus,
    startSession,
    finishSession,
    retryUpload,
    commitCells,
    syncLatest,
    editableNow,
  };
}
