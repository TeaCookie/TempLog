import type { LocalSessionState } from './local-session-store';

/**
 * Pure lifecycle-state decisions for the recorder session (issue #68),
 * split from use-recorder-session.ts so they stay unit-testable without
 * React, Firebase auth, or a DOM — the same pattern session-sync.ts uses
 * for acknowledgement decisions.
 */

/** True when local state still needs a network round trip (draft upload or Finish). */
export function needsSync(state: LocalSessionState | null | undefined): boolean {
  return !!state && (state.finishRequested || state.pendingEnvelope !== null || state.snapshotVersion !== state.lastSyncedVersion);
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
  if (nowMs >= Date.parse(state.deadline)) {
    return 'This session reached its two-hour deadline. Finish to upload the readings recorded in time.';
  }
  return null;
}
