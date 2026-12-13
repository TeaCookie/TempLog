/**
 * Out-of-range counting for the new-upload alert (issue #33).
 *
 * The server never reads values: it only stores opaque session blobs and
 * sends a generic "a session arrived" push. On a manager device that opted
 * into background checks, the service worker decrypts the new session
 * locally and counts readings outside their limits with this module (the
 * plain-JS copy in public/push-alert.js is the service-worker twin).
 *
 * Limits are private device-local configuration (unit types and limits are
 * issue #29): row number -> per-field inclusive range. A value exactly on a
 * bound is in range. Empty and not-recorded cells are never counted, and a
 * cell with no configured limit is not checked. When nothing could be
 * checked the result is null, so callers show the generic arrival notice
 * instead of inventing a count.
 */

export type ReadingRange = { min: number; max: number };
export type FieldReadingLimits = { temp?: ReadingRange; product?: ReadingRange };
/** Limits keyed by 1-based row number as a string. */
export type ReadingLimits = Record<string, FieldReadingLimits>;

export type OutOfRangeResult = { count: number; checked: number };

const FIELDS = ['temp', 'product'] as const;

function isRange(value: unknown): value is ReadingRange {
  if (!value || typeof value !== 'object') return false;
  const range = value as Partial<ReadingRange>;
  return typeof range.min === 'number' && Number.isFinite(range.min) &&
    typeof range.max === 'number' && Number.isFinite(range.max) &&
    range.min <= range.max;
}

export function isValidReadingLimits(value: unknown): value is ReadingLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [key, rowLimits] of Object.entries(value as Record<string, unknown>)) {
    const row = Number(key);
    if (!Number.isInteger(row) || row < 1 || row > 50 || String(row) !== key) return false;
    if (!rowLimits || typeof rowLimits !== 'object' || Array.isArray(rowLimits)) return false;
    const fields = rowLimits as Partial<Record<string, unknown>>;
    if (fields.temp !== undefined && !isRange(fields.temp)) return false;
    if (fields.product !== undefined && !isRange(fields.product)) return false;
    if (fields.temp === undefined && fields.product === undefined) return false;
  }
  return true;
}

/**
 * Count current value cells outside their configured limits in a decoded
 * snapshot payload ({ rows: [{ number, temp, product }] }). Returns null
 * when the payload is malformed or no reading could be checked against a
 * limit, so the caller must not report a count.
 */
export function countOutOfRange(payload: unknown, limits: ReadingLimits | null | undefined): OutOfRangeResult | null {
  if (!limits || !isValidReadingLimits(limits)) return null;
  if (!payload || typeof payload !== 'object') return null;
  const rows = (payload as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return null;

  let count = 0;
  let checked = 0;
  rows.forEach((rawRow, index) => {
    if (!rawRow || typeof rawRow !== 'object') return;
    const row = rawRow as Record<string, unknown>;
    const number = typeof row.number === 'number' && Number.isInteger(row.number) ? row.number : index + 1;
    const rowLimits = limits[String(number)];
    if (!rowLimits) return;
    for (const field of FIELDS) {
      const range = rowLimits[field];
      if (!range) continue;
      const cell = row[field] as { state?: unknown; value?: unknown } | undefined;
      if (!cell || cell.state !== 'value' || typeof cell.value !== 'number' || !Number.isFinite(cell.value)) continue;
      checked += 1;
      if (cell.value < range.min || cell.value > range.max) count += 1;
    }
  });
  return checked > 0 ? { count, checked } : null;
}

/** Notification body for a new-upload alert; null count means generic. */
export function formatNewUploadBody(count: number | null): string {
  if (count === null) return 'A new session arrived.';
  return `A new session arrived. ${count} reading${count === 1 ? '' : 's'} out of range.`;
}
