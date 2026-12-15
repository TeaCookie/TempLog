import {
  fingerprintSetMatches,
  parsePinnedManagerKeys,
  pinnedManagerKeysMatch,
  type PinnedManagerKey,
} from './admin-key-crypto';

/**
 * Pure manager-key trust decisions for the recorder verification flow
 * (issue #121, extracted from use-admin-key-trust.ts so the token-wait
 * and pinning rules are testable without Firebase or React). A missing
 * API token while sign-in/SMS MFA settles is a recoverable wait, never
 * a dead-end error: successful 2FA is not proof the manager key trust
 * step ran, and the fingerprint entry stays reachable while waiting.
 */

export type KeyTrustStatus = 'loading' | 'unverified' | 'trusted' | 'changed' | 'error';

export const WAITING_FOR_SIGN_IN_MESSAGE =
  'Waiting for sign-in to finish after SMS verification. The manager keys load automatically as soon as your sign-in is ready; keep this page open.';

export const MANAGER_KEYS_NOT_LOADED_MESSAGE =
  'The manager keys have not loaded yet. Wait for them to load, or use Retry loading manager keys, then enter the full fingerprint set from your manager.';

export const FINGERPRINT_SET_MISMATCH_MESSAGE =
  'The entered fingerprints do not match the full manager set offered by the server. Check the values your manager gave you and try again. Do not copy fingerprints from this device: that would prove nothing.';

export type ManagerKeyLoadPlan = { action: 'wait-for-token' } | { action: 'fetch' };

/** No token yet means keep waiting for sign-in; it must never become an error state. */
export function planManagerKeyLoad(token: string | null): ManagerKeyLoadPlan {
  return token ? { action: 'fetch' } : { action: 'wait-for-token' };
}

/** The fingerprint entry renders in every non-trusted state, including loading and error. */
export function fingerprintEntryReachable(status: KeyTrustStatus): boolean {
  return status !== 'trusted';
}

export function trustStateForDownloadedKeys(
  downloaded: PinnedManagerKey[],
  pinnedValue: string | null,
  legacyPinnedValue: string | null,
): { status: 'trusted' | 'changed' | 'unverified'; message: string } {
  const pinned = parsePinnedManagerKeys(pinnedValue);
  if (pinned.length) {
    return pinnedManagerKeysMatch(pinned, downloaded)
      ? { status: 'trusted', message: 'This device has already verified the full manager fingerprint set.' }
      : {
          status: 'changed',
          message: 'The manager fingerprint set offered by the server has changed since this device trusted it. Get the new set from your managers through a separate trusted channel and enter it below. If nobody told you about a change, stop and contact your manager before continuing.',
        };
  }
  return {
    status: 'unverified',
    message: legacyPinnedValue
      ? 'This device verified a single manager key previously. Get the full current fingerprint set from your managers through a separate trusted channel, then enter every value below.'
      : 'Get the full manager fingerprint set from your managers through a separate trusted channel, then enter every value below.',
  };
}

/**
 * Fingerprints pin only the complete downloaded set: nothing loaded yet
 * is an actionable retry prompt, and any partial or substituted set is
 * a mismatch. The empty current set never accepts.
 */
export function evaluateFingerprintVerification(
  entered: string[],
  currentKeyIds: string[],
): { accepted: true } | { accepted: false; message: string } {
  if (!currentKeyIds.length) return { accepted: false, message: MANAGER_KEYS_NOT_LOADED_MESSAGE };
  if (!fingerprintSetMatches(entered, currentKeyIds)) {
    return { accepted: false, message: FINGERPRINT_SET_MISMATCH_MESSAGE };
  }
  return { accepted: true };
}
