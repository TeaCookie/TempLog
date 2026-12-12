/**
 * Failed-unlock backoff and passphrase guidance (issue #74, spec 12.1).
 *
 * Backoff state (failure count and next-allowed timestamp only — never a
 * passphrase or key) persists in `sessionStorage` so a page reload cannot
 * reset it within the tab; it resets on a successful unlock. This slows
 * online guessing through this browser only. It cannot stop offline
 * guessing against a stolen envelope, and clearing site storage resets it;
 * the server-side envelope-fetch throttle and audit are the anomaly signal
 * for that case. PBKDF2 iterations stay fixed at 600,000 (see
 * admin-key-crypto.ts) regardless of backoff.
 */

export const MIN_PASSPHRASE_LENGTH = 12;

export const UNLOCK_BACKOFF_STORAGE_KEY = 'templog.unlock-backoff-v1';
export const UNLOCK_BACKOFF_BASE_MS = 1000;
export const UNLOCK_BACKOFF_MAX_MS = 5 * 60 * 1000;

export type BackoffStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type UnlockBackoffState = {
  failures: number;
  nextAllowedAtMs: number;
  updatedAtMs: number;
};

/** Exponential delay after `failures` consecutive failures, capped at 5 minutes. */
export function computeBackoffDelayMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= 0) return 0;
  const delay = UNLOCK_BACKOFF_BASE_MS * 2 ** (Math.floor(failures) - 1);
  return Math.min(delay, UNLOCK_BACKOFF_MAX_MS);
}

function storageKey(identityKey: string): string {
  return `${UNLOCK_BACKOFF_STORAGE_KEY}:${identityKey}`;
}

const memoryFallback = new Map<string, string>();
const memoryStorage: BackoffStorage = {
  getItem: (key) => memoryFallback.get(key) ?? null,
  setItem: (key, value) => { memoryFallback.set(key, value); },
  removeItem: (key) => { memoryFallback.delete(key); },
};

/** `sessionStorage` when available (survives reload in-tab), else in-memory. */
export function defaultBackoffStorage(): BackoffStorage {
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch { /* Storage can throw in restricted contexts; fall through. */ }
  return memoryStorage;
}

export function readBackoffState(
  storage: BackoffStorage,
  identityKey: string,
): UnlockBackoffState | null {
  try {
    const raw = storage.getItem(storageKey(identityKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UnlockBackoffState>;
    if (typeof parsed.failures !== 'number' || typeof parsed.nextAllowedAtMs !== 'number' ||
      typeof parsed.updatedAtMs !== 'number' || parsed.failures < 0) return null;
    return {
      failures: Math.floor(parsed.failures),
      nextAllowedAtMs: parsed.nextAllowedAtMs,
      updatedAtMs: parsed.updatedAtMs,
    };
  } catch { return null; }
}

export function backoffRemainingMs(state: UnlockBackoffState | null, atMs: number): number {
  if (!state) return 0;
  return Math.max(0, state.nextAllowedAtMs - atMs);
}

/** Record one failed unlock; returns the persisted state including the new wait. */
export function recordFailedUnlock(
  storage: BackoffStorage,
  identityKey: string,
  atMs: number,
): UnlockBackoffState {
  const previous = readBackoffState(storage, identityKey);
  const failures = (previous?.failures ?? 0) + 1;
  const state: UnlockBackoffState = {
    failures,
    nextAllowedAtMs: atMs + computeBackoffDelayMs(failures),
    updatedAtMs: atMs,
  };
  try { storage.setItem(storageKey(identityKey), JSON.stringify(state)); } catch { /* Keep returning the in-memory state. */ }
  return state;
}

/** A successful unlock (passphrase or recovery) clears the backoff. */
export function resetUnlockBackoff(storage: BackoffStorage, identityKey: string): void {
  try { storage.removeItem(storageKey(identityKey)); } catch { /* Nothing to clear. */ }
}

export type PassphraseAssessment = {
  length: number;
  meetsMinimum: boolean;
  /** Non-blocking improvement suggestions; empty when nothing is missing. */
  suggestions: string[];
};

/**
 * Strength guidance for a new cryptographic passphrase. Only the 12-character
 * minimum blocks setup (enforced by the forms); the rest are suggestions, so
 * an unusual but long passphrase is never rejected for lacking a symbol.
 */
export function assessPassphrase(passphrase: string): PassphraseAssessment {
  const suggestions: string[] = [];
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    suggestions.push(`Use at least ${MIN_PASSPHRASE_LENGTH} characters (currently ${passphrase.length}).`);
  } else if (passphrase.length < 16) {
    suggestions.push('A longer passphrase (16+ characters) is stronger.');
  }
  if (!/[a-z]/.test(passphrase)) suggestions.push('Add a lower-case letter.');
  if (!/[A-Z]/.test(passphrase)) suggestions.push('Add an upper-case letter.');
  if (!/[0-9]/.test(passphrase)) suggestions.push('Add a number.');
  if (!/[^A-Za-z0-9]/.test(passphrase)) suggestions.push('Add a symbol.');
  return { length: passphrase.length, meetsMinimum: passphrase.length >= MIN_PASSPHRASE_LENGTH, suggestions };
}
