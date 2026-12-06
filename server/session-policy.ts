export const SESSION_LIFETIME_MS = 16 * 60 * 60 * 1000;

export function isValidDailySmsSession(authTimeSeconds: number, secondFactor: string | undefined, nowMs = Date.now()): boolean {
  const ageMs = nowMs - authTimeSeconds * 1000;
  if (secondFactor !== 'phone' || ageMs < 0 || ageMs > SESSION_LIFETIME_MS) return false;

  // A second factor is valid through its UTC calendar day, even when its 16-hour session ends sooner.
  return new Date(authTimeSeconds * 1000).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
}

export function dailySmsSessionExpiresAt(authTimeSeconds: number): number {
  const signedInAt = new Date(authTimeSeconds * 1000);
  const nextUtcDay = Date.UTC(signedInAt.getUTCFullYear(), signedInAt.getUTCMonth(), signedInAt.getUTCDate() + 1);
  return Math.min(authTimeSeconds * 1000 + SESSION_LIFETIME_MS, nextUtcDay);
}
