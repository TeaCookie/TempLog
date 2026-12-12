/**
 * Cryptographic unlock session for the manager admin key (issue #74, spec 6.3).
 *
 * This is the single lifecycle every unlock path funnels through: passphrase
 * unlock today, and the opt-in biometric unlock from issue #11 when it rebases
 * onto this branch (its `acceptUnlockedPrivateKey` should call `unlock()` here
 * instead of setting React state directly). The account (Firebase) session is
 * separate and is never touched by locking here; locking only drops the
 * decrypted private-key material.
 *
 * Limits: JavaScript strings are immutable and may be copied by the garbage
 * collector, so a PEM string cannot be reliably zeroed. Locking therefore
 * drops every reference this session holds, zeroes any mutable byte buffers
 * handed in, drops any `CryptoKey` handle, and notifies the owner so the UI
 * can unmount decrypted content. That is "as far as practical" in a browser.
 */

export const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000;

export type LockReason = 'idle' | 'absolute' | 'manual';

export type UnlockMaterial = {
  /** Decrypted private key in PEM form. Cleared (reference dropped) on lock. */
  privateKeyPem?: string;
  /** Optional non-exportable key handle (future biometric path). Dropped on lock. */
  cryptoKey?: CryptoKey | null;
  /** Optional mutable raw key bytes. Zeroed in place on lock. */
  privateKeyBytes?: Uint8Array;
};

export type UnlockSessionOptions = {
  now?: () => number;
  idleTimeoutMs?: number;
  absoluteTimeoutMs?: number;
  onLock?: (reason: LockReason) => void;
};

export class UnlockSession {
  readonly idleTimeoutMs: number;
  readonly absoluteTimeoutMs: number;

  private readonly now: () => number;
  private readonly onLock: ((reason: LockReason) => void) | undefined;

  private privateKeyPemRef: string | null = null;
  private cryptoKeyRef: CryptoKey | null = null;
  private privateKeyBytesRef: Uint8Array | null = null;
  private unlockedAtMs: number | null = null;
  private lastActivityAtMs: number | null = null;

  constructor(options: UnlockSessionOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.absoluteTimeoutMs = options.absoluteTimeoutMs ?? ABSOLUTE_TIMEOUT_MS;
    this.onLock = options.onLock;
  }

  /** Start (or restart) an unlocked session, replacing any previous material. */
  unlock(material: UnlockMaterial, atMs?: number): void {
    this.clearMaterial();
    const at = atMs ?? this.now();
    this.privateKeyPemRef = material.privateKeyPem ?? null;
    this.cryptoKeyRef = material.cryptoKey ?? null;
    this.privateKeyBytesRef = material.privateKeyBytes ?? null;
    this.unlockedAtMs = at;
    this.lastActivityAtMs = at;
  }

  /**
   * Record user activity. Returns true while still unlocked. If the idle or
   * absolute limit has already passed, the session locks instead and this
   * returns false; activity never extends the absolute limit.
   */
  recordActivity(atMs?: number): boolean {
    if (this.expiredReason(atMs)) return false;
    if (this.lastActivityAtMs !== null) this.lastActivityAtMs = atMs ?? this.now();
    return this.unlockedAtMs !== null;
  }

  /**
   * Lock if either limit has passed at `atMs`. Returns true when the session
   * is locked afterwards (including when it was already locked).
   */
  checkExpiry(atMs?: number): boolean {
    return this.expiredReason(atMs) !== null || this.unlockedAtMs === null;
  }

  /**
   * True when key material is held and neither limit has passed at `atMs`.
   * Querying after a limit locks the session (and clears material) rather
   * than reporting expired-but-still-usable.
   */
  isUnlocked(atMs?: number): boolean {
    return this.unlockedAtMs !== null && this.expiredReason(atMs) === null;
  }

  /**
   * Browser visibility/focus changes never lock by themselves (spec 6.3).
   * Becoming visible again only re-checks the time-based limits, so time
   * spent hidden counts toward inactivity but a tab switch inside the
   * window leaves the session unlocked.
   */
  onVisibilityChange(hidden: boolean, atMs?: number): boolean {
    if (hidden) return this.unlockedAtMs !== null;
    return this.isUnlocked(atMs);
  }

  /** Drop all key material now. Idempotent; notifies once per unlock. */
  lock(reason: LockReason = 'manual'): void {
    const wasUnlocked = this.unlockedAtMs !== null;
    this.clearMaterial();
    this.unlockedAtMs = null;
    this.lastActivityAtMs = null;
    if (wasUnlocked) this.onLock?.(reason);
  }

  getPrivateKeyPem(): string | null {
    return this.isUnlocked() ? this.privateKeyPemRef : null;
  }

  getCryptoKey(): CryptoKey | null {
    return this.isUnlocked() ? this.cryptoKeyRef : null;
  }

  hasKeyMaterial(): boolean {
    return this.privateKeyPemRef !== null || this.cryptoKeyRef !== null || this.privateKeyBytesRef !== null;
  }

  remainingIdleMs(atMs?: number): number {
    if (this.lastActivityAtMs === null) return 0;
    return Math.max(0, this.lastActivityAtMs + this.idleTimeoutMs - (atMs ?? this.now()));
  }

  remainingAbsoluteMs(atMs?: number): number {
    if (this.unlockedAtMs === null) return 0;
    return Math.max(0, this.unlockedAtMs + this.absoluteTimeoutMs - (atMs ?? this.now()));
  }

  private expiredReason(atMs?: number): LockReason | null {
    if (this.unlockedAtMs === null || this.lastActivityAtMs === null) return null;
    const at = atMs ?? this.now();
    // Absolute first: at the 8h boundary both limits may have passed.
    if (at - this.unlockedAtMs >= this.absoluteTimeoutMs) {
      this.lock('absolute');
      return 'absolute';
    }
    if (at - this.lastActivityAtMs >= this.idleTimeoutMs) {
      this.lock('idle');
      return 'idle';
    }
    return null;
  }

  private clearMaterial(): void {
    if (this.privateKeyBytesRef) this.privateKeyBytesRef.fill(0);
    this.privateKeyBytesRef = null;
    this.privateKeyPemRef = null;
    this.cryptoKeyRef = null;
  }
}
