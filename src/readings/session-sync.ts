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

/**
 * Bound on every recorder sync fetch (#165): a hung upload aborts at this
 * timeout instead of stalling sync (and, before decoupling, local entry)
 * forever. The draft envelope is ~64 KiB, so a healthy connection answers
 * well within it; a timed-out attempt keeps the readings encrypted locally
 * and retries on the next heartbeat/reconnect trigger.
 */
export const SYNC_FETCH_TIMEOUT_MS = 15_000;

export class SyncTimeoutError extends Error {
  readonly code = 'sync-timeout';
  constructor(timeoutMs: number) {
    super(`The connection timed out after ${Math.round(timeoutMs / 1000)} seconds. Your readings stay saved on this phone and will upload when the connection returns.`);
    this.name = 'SyncTimeoutError';
  }
}

export function isSyncTimeoutError(error: unknown): boolean {
  return error instanceof SyncTimeoutError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'sync-timeout');
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * `fetch` bounded by an `AbortController` timeout (#165). The underlying
 * request is aborted when the timeout fires, and the returned promise
 * rejects with `SyncTimeoutError` even if the fetch implementation never
 * settles on abort. A caller-supplied signal is linked through.
 */
export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  input: string,
  init: RequestInit = {},
  timeoutMs: number = SYNC_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const external = init.signal ?? undefined;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const responsePromise = fetchImpl(input, { ...init, signal: controller.signal });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Reject first: aborting synchronously rejects a well-behaved fetch
        // with its own AbortError, which must not win the race above.
        reject(new SyncTimeoutError(timeoutMs));
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([responsePromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** Reject with `SyncTimeoutError` if `promise` has not settled within `timeoutMs`. */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number = SYNC_FETCH_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SyncTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Single-flight sync runner that only ever uploads the latest state (#165):
 * concurrent triggers coalesce into the in-flight run, and when another
 * trigger arrived during that run one follow-up run executes — reading the
 * then-latest state — provided `shouldRunAgain` still reports pending work.
 * Superseded snapshot versions are skipped, never queued for upload. A
 * trigger made while idle always runs once (callers gate heartbeat and
 * reconnect triggers with `syncDue` first, as before).
 */
export function createLatestOnlySyncRunner(
  run: () => Promise<void>,
  shouldRunAgain: () => boolean,
): { trigger: () => Promise<void>; isRunning: () => boolean } {
  let running: Promise<void> | null = null;
  let again = false;
  async function loop(): Promise<void> {
    try {
      do {
        again = false;
        await run();
      } while (again && shouldRunAgain());
    } finally {
      running = null;
    }
  }
  return {
    trigger() {
      if (running) {
        again = true;
        return running;
      }
      running = loop();
      return running;
    },
    isRunning: () => running !== null,
  };
}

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
 * Issue #22 deadline rule: the recording window closes two hours after
 * the start of the server-assigned UTC hour slot. The deadline is always
 * derived from the server slot, never from the device clock or the time
 * the recorder happened to start.
 */
export const SESSION_DEADLINE_WINDOW_MS = 2 * 60 * 60 * 1000;

export function deadlineFromHourSlot(hourSlotUtc: string): string | null {
  const slotMs = Date.parse(hourSlotUtc);
  if (Number.isNaN(slotMs)) return null;
  return new Date(slotMs + SESSION_DEADLINE_WINDOW_MS).toISOString();
}

/** Entry is closed at the deadline instant itself and at every moment after it. */
export function isEntryClosedAtDeadline(deadline: string | null | undefined, nowMs: number): boolean {
  if (!deadline) return false;
  const deadlineMs = Date.parse(deadline);
  return !Number.isNaN(deadlineMs) && nowMs >= deadlineMs;
}

export function serverFinalized(session: { recordingStatus?: string | null } | null | undefined): boolean {
  return session?.recordingStatus === 'finalized';
}

/**
 * Whether the recorder may still enter a reading. Entry closes when the
 * session was finished on this phone, when the server says the recording
 * window is finalized (learned on reconnect), or at/after the deadline.
 * The deadline may be supplied directly or derived from the server hour
 * slot; with no parseable deadline evidence only the finalization flags
 * close entry.
 */
export function entryAllowed(args: {
  nowMs: number;
  deadline?: string | null;
  hourSlotUtc?: string | null;
  recordingStatus?: string | null;
  finishRequested?: boolean;
}): boolean {
  if (args.finishRequested) return false;
  if (serverFinalized(args)) return false;
  const deadline = args.deadline ?? (args.hourSlotUtc ? deadlineFromHourSlot(args.hourSlotUtc) : null);
  return !isEntryClosedAtDeadline(deadline, args.nowMs);
}

export type ReconnectFinalizationAction = 'clear-local' | 'close-and-upload';

/**
 * What a reconnecting recorder must do upon learning the server state:
 * finalized + sync-complete clears the local copy (both confirmations are
 * present); finalized + sync-pending closes entry and uploads the
 * in-window readings still held locally. Finalized is never treated as
 * sync-complete, and a draft is never cleared.
 */
export function reconnectFinalizationAction(
  session: { recordingStatus?: string | null; syncStatus?: string | null } | null | undefined,
): ReconnectFinalizationAction | null {
  if (!serverFinalized(session)) return null;
  return session?.syncStatus === 'complete' ? 'clear-local' : 'close-and-upload';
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
