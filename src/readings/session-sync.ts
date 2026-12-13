/**
 * Pure decision helpers for the frozen #76 session contract
 * (`/api/readings/sessions/...`). ReadingForm owns the network calls; these
 * functions decide what each acknowledgement means so the rules stay
 * unit-testable without a DOM or a server:
 *
 * - a draft ack never permits local deletion;
 * - local deletion requires a finalization ack AND a sync-complete ack
 *   (finalize alone leaves sync pending under #76);
 * - conflict codes map to honest recorder-facing messages, including the
 *   take-over device case where another device owns the slot.
 */

/**
 * Offline sync schedule (#21): a local commit syncs after a short debounce
 * so rapid cell entries coalesce into one complete-replacement upload; a
 * 60-second heartbeat retries whatever is still queued while the recorder
 * stays online; reconnect (load, sign-in/trust ready, `online` event)
 * syncs immediately. Lengthen the heartbeat rather than switching to
 * incremental uploads if bandwidth becomes a concern (spec Section 4.2).
 */
export const SYNC_DEBOUNCE_MS = 2_000;
export const SYNC_HEARTBEAT_MS = 60_000;

export type SyncTrigger = 'save' | 'heartbeat' | 'reconnect';

/**
 * Whether `trigger` should start a sync attempt. A save always schedules
 * one (the caller just committed, so work is pending by construction);
 * heartbeat and reconnect attempts run only when the encrypted local
 * queue still holds unsynchronized work.
 */
export function syncDue(trigger: SyncTrigger, hasPendingWork: boolean): boolean {
  return trigger === 'save' || hasPendingWork;
}

export type SessionAckBody = {
  ack?: string;
  draftAck?: boolean;
  finalizationAck?: boolean;
  syncCompleteAck?: boolean;
  recordingStatus?: string;
  syncStatus?: string;
  code?: string;
  error?: string;
};

export type ServerSessionFields = {
  id?: string;
  sessionId?: string;
  hourSlot?: string;
  hourSlotUtc?: string;
  deadline?: string;
  snapshotVersion?: number;
  recordingStatus?: string;
  syncStatus?: string;
};

/** Nested `session` object wins; top-level frozen fields are the fallback. */
export function serverSessionOf(body: ServerSessionFields & { session?: ServerSessionFields }): ServerSessionFields | undefined {
  return body.session ?? (body.id || body.sessionId ? body : undefined);
}

export function draftAckAccepted(result: SessionAckBody): boolean {
  return result.ack === 'draft' || result.draftAck === true;
}

export function finalizeAckAccepted(result: SessionAckBody): boolean {
  return result.ack === 'finalize' || result.finalizationAck === true;
}

export function syncCompleteAckAccepted(result: SessionAckBody): boolean {
  return result.ack === 'sync-complete' || result.syncCompleteAck === true;
}

/**
 * The single rule for deleting the encrypted local copy: the server must
 * have confirmed both finalization and that every valid reading is durably
 * synchronized. A finalize-only ack (sync still pending) keeps local data.
 */
export function mayDeleteLocalAfterFinalize(result: SessionAckBody): boolean {
  return finalizeAckAccepted(result) && syncCompleteAckAccepted(result);
}

export const REVOKED_SIGN_IN_MESSAGE =
  'Your sign-in has expired or was replaced by a sign-in on another device. Sign in again on this device to continue.';

export function isRevokedStatus(status: number): boolean {
  return status === 401;
}

export type SyncHttpError = Error & { status?: number; code?: string };

export function httpSyncError(status: number, serverMessage: string | undefined, fallback: string, code?: string): SyncHttpError {
  const error = new Error(
    isRevokedStatus(status) ? REVOKED_SIGN_IN_MESSAGE : (serverMessage ?? fallback),
  ) as SyncHttpError;
  error.status = status;
  error.code = code;
  return error;
}

/**
 * Conflict codes where re-uploading the identical snapshot can never
 * succeed (the server already holds a newer or different copy). The client
 * pauses sync for that version instead of retrying it on every heartbeat;
 * a new local commit bumps the version and sync resumes.
 */
export function isSyncConflictCode(code: string | undefined): boolean {
  return code === 'stale-snapshot' || code === 'snapshot-version-conflict' || code === 'session-complete';
}

/** Recorder-facing message for a server conflict code (or HTTP status). */
export function conflictMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'slot-finalized':
      return 'This hour slot has already been finalized.';
    case 'slot-in-progress':
      return 'This hour already has a session in progress on another device. Continue on that device; readings recorded there cannot be recovered here.';
    case 'stale-snapshot':
      return 'A newer copy of this session is already on the server, so this older snapshot was not uploaded.';
    case 'snapshot-version-conflict':
      return 'A different snapshot already uses this version on the server. Your readings stay saved on this phone.';
    case 'session-complete':
      return 'This finalized session is already fully uploaded and cannot be changed.';
    case 'not-finalized':
      return 'This session is not finalized yet.';
    default:
      return fallback;
  }
}
