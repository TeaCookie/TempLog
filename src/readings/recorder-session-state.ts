import type { LocalSessionState } from './local-session-store';
import { isEntryClosedAtDeadline, REVOKED_SIGN_IN_MESSAGE } from './session-sync';

/**
 * Pure lifecycle-state decisions for the recorder session (issue #68),
 * split from use-recorder-session.ts so they stay unit-testable without
 * React, Firebase auth, or a DOM — the same pattern session-sync.ts uses
 * for acknowledgement decisions.
 */

/** True when local state still needs a network round trip (draft upload or Finish). */
export function needsSync(state: LocalSessionState | null | undefined): boolean {
  if (!state) return false;
  // A version the server rejected as stale/conflicting pauses sync: the
  // identical snapshot can never be accepted, so heartbeat/reconnect
  // retries would only repeat the same 409. A new local commit bumps the
  // version past the blocked one and sync resumes.
  if (state.snapshotVersion === state.syncBlockedVersion) return false;
  return state.finishRequested || state.pendingEnvelope !== null || state.snapshotVersion !== state.lastSyncedVersion;
}

export type RecorderPhase = 'loading' | 'storage-unsupported' | 'start' | 'finish-pending' | 'recording';

/** The form's top-level display phase; first match wins, as in the old JSX chain. */
export function recorderPhase(args: {
  loaded: boolean;
  storageAvailable: boolean;
  state: LocalSessionState | null;
}): RecorderPhase {
  if (!args.loaded) return 'loading';
  if (!args.storageAvailable) return 'storage-unsupported';
  if (!args.state) return 'start';
  if (args.state.finishRequested) return 'finish-pending';
  return 'recording';
}

/** The form heading for the current session state, as shown before this extraction. */
export function recorderTitle(args: {
  finishRequested: boolean;
  resumedAtLoad: boolean;
  state: LocalSessionState | null;
}): string {
  if (args.finishRequested) return 'Finish queued';
  if (args.resumedAtLoad && args.state) return 'Resume session';
  return 'Record a session';
}

/**
 * Why entry is blocked for an existing session, or null when editable.
 * The no-session case is handled by the caller (blocked silently), and
 * the storage-unavailable case keeps its own message in the hook.
 */
export function entryBlockMessage(state: LocalSessionState, nowMs: number): string | null {
  if (state.finishRequested) return 'This session is finished on this phone and waiting to upload.';
  if (isEntryClosedAtDeadline(state.deadline, nowMs)) {
    return 'This session reached its two-hour deadline. Finish to upload the readings recorded in time.';
  }
  return null;
}

export type ServerSessionSummary = {
  recordingStatus?: string;
  syncStatus?: string;
};

export type LoadedReconciliation =
  | { action: 'clear-local'; status: string }
  | { action: 'queue-finish'; status: string }
  | { action: 'blocked-other-device'; status: string }
  | { action: 'revoked'; status: string }
  | { action: 'keep' };

/**
 * Reload reconciliation (#67): a locally persisted session is matched
 * against the server state fetched on startup.
 *
 * - finalized + sync complete: the server copy is durable, so the
 *   encrypted local copy is deleted and the recorder sees no read-only
 *   finalized history;
 * - finalized + sync pending: Finish stays in effect after reload — the
 *   caller queues it (persisting `finishRequested`) and uploads the
 *   in-window readings recorded locally;
 * - 403: the session belongs to another device; keep the local copy and
 *   say so honestly instead of silently replacing the server draft;
 * - 401: the recorder sign-in was revoked (take-over); keep local data;
 * - anything else (draft, offline, no token): keep the local session and
 *   let the normal sync/heartbeat path retry.
 */
export function reconcileLoadedSession(
  server: ServerSessionSummary | null | undefined,
  errorStatus?: number,
): LoadedReconciliation {
  if (errorStatus === 401) return { action: 'revoked', status: REVOKED_SIGN_IN_MESSAGE };
  if (errorStatus === 403) {
    return {
      action: 'blocked-other-device',
      status: 'This session belongs to another device. Continue on that device; its readings cannot be recovered here.',
    };
  }
  if (server?.recordingStatus === 'finalized' && server.syncStatus === 'complete') {
    return { action: 'clear-local', status: 'Session finished and uploaded.' };
  }
  if (server?.recordingStatus === 'finalized' && server.syncStatus === 'pending') {
    return {
      action: 'queue-finish',
      status: 'This session was finalized on the server. Uploading the readings recorded in time.',
    };
  }
  return { action: 'keep' };
}

export type CommitDecision =
  | { action: 'proceed' }
  | { action: 'adopt-persisted'; state: LocalSessionState | null; status: string };

/**
 * Cross-tab commit guard (#67): two tabs of the same browser share one
 * encrypted local snapshot. Before persisting a new commit, the hook
 * re-reads the persisted state; if another tab has moved past the
 * in-memory copy (newer version, queued Finish, a different session, or
 * a finished-and-wiped snapshot), this tab must adopt the persisted
 * state instead of overwriting it with a stale-based snapshot that
 * would collide on `snapshot_version`.
 */
export function commitDecision(
  persisted: LocalSessionState | null,
  current: LocalSessionState,
): CommitDecision {
  if (!persisted) {
    return {
      action: 'adopt-persisted',
      state: null,
      status: 'This session has finished and uploaded.',
    };
  }
  if (persisted.sessionId !== current.sessionId) {
    return {
      action: 'adopt-persisted',
      state: persisted,
      status: 'This session changed on this phone. Review the current session before recording again.',
    };
  }
  if (persisted.finishRequested && !current.finishRequested) {
    return {
      action: 'adopt-persisted',
      state: persisted,
      status: 'This session is finished on this phone and waiting to upload.',
    };
  }
  if (persisted.snapshotVersion > current.snapshotVersion) {
    return {
      action: 'adopt-persisted',
      state: persisted,
      status: 'This session was updated in another tab on this phone. Review it before recording again.',
    };
  }
  return { action: 'proceed' };
}
