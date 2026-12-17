import {
  fingerprintSetMatches,
  normalizeFingerprint,
  parsePinnedManagerKeys,
  pinnedManagerKeysMatch,
  type PinnedManagerKey,
} from './admin-key-crypto';
import type { DirectoryManager } from './owner-directory';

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
  'The manager keys have not loaded yet. Wait for them to load, or reload this page, then enter the fingerprint(s) from your manager.';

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
      // #135: the pin is per browser/app origin, so entering it again on a
      // different surface (browser vs installed app) is expected, not a loss
      // of trust — say so at the prompt instead of surprising the recorder.
      : 'This is the first verification on this browser or app install; each one keeps its own verified list, so entering the set here does not carry over to the other. Get the full manager fingerprint set from your managers through a separate trusted channel, then enter every value below.',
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

export const FINGERPRINT_VERIFIED_MESSAGE =
  'The full manager fingerprint set verified and saved on this device.';

export const FINGERPRINT_SAVE_FAILED_MESSAGE =
  'The fingerprints matched, but this browser or app could not save them on this device, so verification is not complete. Enable site storage for this app, then enter the set again.';

/**
 * The single outcome rule for a fingerprint submission (#135): accepted
 * input transitions to `trusted` only when the pin was actually persisted
 * (the caller confirms by reading it back); a save failure stays in the
 * entry state with an actionable message instead of a dead-end error.
 */
/**
 * Signed-directory trust mode (#138): when the server offers an
 * owner-signed manager directory, the recorder pins only the owner's
 * signing fingerprint (the root) once, out-of-band. Manager additions
 * and removals then verify through the owner's signature instead of
 * re-gathering every manager's fingerprint. Without a directory the
 * legacy full-set entry above applies unchanged.
 */
export type TrustEntryMode = 'full-set' | 'owner-root';

export const ROOT_FINGERPRINT_MISMATCH_MESSAGE =
  'The owner signing fingerprint you entered does not match the owner signing key offered for this device. Ask the owner for the current signing fingerprint from their dashboard (or its QR code), then try again. Do not copy fingerprints from this device: that would prove nothing.';

export const ROOT_SAVE_FAILED_MESSAGE =
  'The owner fingerprint matched, but this browser or app could not save it on this device, so verification is not complete. Enable site storage for this app, then enter the owner fingerprint again.';

export const DIRECTORY_INVALID_MESSAGE =
  'The signed manager directory does not match the manager keys offered for this device, or its owner signature is invalid. Do not record readings: ask the owner to republish the manager directory, then reload this page.';

/** The single entered fingerprint must be exactly the signing root (#138). */
export function enteredRootMatches(entered: string[], signingKeyId: string): boolean {
  return entered.length === 1 && normalizeFingerprint(entered[0]) === normalizeFingerprint(signingKeyId);
}

/** Directory entries and downloaded keys must be the same set (IDs + fingerprints). */
export function directoryManagersMatchDownloaded(
  directoryManagers: DirectoryManager[],
  downloaded: PinnedManagerKey[],
): boolean {
  if (!directoryManagers.length || directoryManagers.length !== downloaded.length) return false;
  const downloadedById = new Map(downloaded.map(manager => [manager.managerIdentityId, normalizeFingerprint(manager.keyId)]));
  return directoryManagers.every(manager => downloadedById.get(manager.managerIdentityId) === normalizeFingerprint(manager.keyId));
}

export function fingerprintVerificationOutcome(
  entered: string[],
  currentKeyIds: string[],
  persisted: boolean,
): { status: 'trusted' | 'unverified'; message: string } {
  const evaluated = evaluateFingerprintVerification(entered, currentKeyIds);
  if (!evaluated.accepted) return { status: 'unverified', message: evaluated.message };
  return persisted
    ? { status: 'trusted', message: FINGERPRINT_VERIFIED_MESSAGE }
    : { status: 'unverified', message: FINGERPRINT_SAVE_FAILED_MESSAGE };
}
