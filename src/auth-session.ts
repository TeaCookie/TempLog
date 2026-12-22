// Pure session-routing decisions for auth.ts (#134/#135), extracted so the
// rules are testable without Firebase or a DOM.

export type EnrollmentRoute = 'manager' | 'recorder' | 'choice';

/**
 * Role-aware enrollment routing (#134). A recorder sign-in rejected for a
 * missing SMS factor must open recorder enrollment, never the manager form;
 * only an unknown role (lookup failed) falls back to asking the user.
 */
export function enrollmentRouteForRole(role: string | undefined | null): EnrollmentRoute {
  if (role === 'manager') return 'manager';
  if (role === 'recorder') return 'recorder';
  return 'choice';
}

/** What observeUser should do after a failed /api/auth/me check. */
export type MeFailureDecision = 'retry' | 'sign-out' | 'transient';

/**
 * Post-MFA stamp race guard (#135): right after SMS verification the
 * login-event stamp may not be recorded yet, so the first /me can 401 even
 * though the session is valid. Only an exhausted retry sequence (including
 * a forced token refresh + login-event re-post by the caller) is definitive
 * enough to sign the user out on a 401. A 403 means the account has no
 * active TempLog role (disabled or never provisioned): that is definitive
 * too — treat the account as unauthenticated and sign out, keeping nothing.
 * Other statuses (503/5xx) and network failures are transient: keep the
 * Firebase session and any known user.
 * `status === null` means the fetch itself failed.
 */
export function decideMeFailure(
  status: number | null,
  attempt: number,
  maxAttempts = 2,
): MeFailureDecision {
  if (status === 403) return 'sign-out';
  if (status === 401) return attempt < maxAttempts ? 'retry' : 'sign-out';
  return 'transient';
}

/**
 * Cross-tab primary-enrollment hold (#149): Firebase primary auth
 * persistence is shared across tabs, so a second tab whose own JS
 * memory never set the pending flag would otherwise run the /me
 * retry sequence and sign the shared session out from under the
 * enrolling tab (#135 retry exhaustion). The enrolling tab publishes
 * a timestamped localStorage flag; other tabs hold while it is fresh.
 * The freshness bound keeps a stale flag (enrolling tab closed
 * mid-flow) from holding forever.
 */
export const PRIMARY_ENROLLMENT_HOLD_MS = 15 * 60_000;

export function shouldHoldForPrimaryEnrollment(
  hasPendingEnrollment: boolean,
  flagTimestamp: number | null,
  now: number,
): boolean {
  if (hasPendingEnrollment) return true;
  if (flagTimestamp === null) return false;
  return flagTimestamp <= now && now - flagTimestamp < PRIMARY_ENROLLMENT_HOLD_MS;
}

export type EnrollmentCompletionAction = 'daily-fallback' | 'failed';

/**
 * After in-place primary enrollment (#139), the refreshed token's /me
 * verdict decides how completion proceeds: a 401 means the provider's
 * post-enrollment token still lacks an accepted second factor, so the
 * client auto-drives the daily SMS sign-in (zero manual re-entry);
 * anything else is a hard failure the caller surfaces.
 */
export function enrollmentCompletionAction(rejectedStatus: number): EnrollmentCompletionAction {
  return rejectedStatus === 401 ? 'daily-fallback' : 'failed';
}

/**
 * Unverified `auth_time` claim from a Firebase ID token, used only to dedupe
 * login-event posts (the stamp is stable across token refreshes). Never
 * trusted for authorization — the server verifies every token itself.
 */
export function authTimeFromIdToken(token: string): number | undefined {
  try {
    const payload = token.split('.')[1];
    if (!payload) return undefined;
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(base64)) as { auth_time?: unknown };
    return typeof parsed.auth_time === 'number' ? parsed.auth_time : undefined;
  } catch {
    return undefined;
  }
}
