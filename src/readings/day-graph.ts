import {
  isVoided,
  voidKeySet,
  type ReadingField,
  type SessionPayload,
  type VoidAnnotation,
} from './voiding';

/**
 * Day graph for a chosen row, exact view (issue #25).
 *
 * Pure merge of decrypted session payloads (the frozen #21 snapshot shape:
 * `{ version: 1, hourSlot, rows[50] }`, each cell carrying its full change
 * history) into the point list for one row over one UTC day. The admin
 * decrypts every session locally (see AdminReadings); this module only
 * selects and orders readings, so it is unit-testable without a browser,
 * network, or keys.
 *
 * Exact view means every recorded history entry is a point: value entries
 * carry their temperature, empty entries stay distinct from values (and
 * from missed/not-recorded cells, which have no history and yield no
 * point). Readings from two recorders for the same hour both appear, in
 * recorded-time order, attributed to their account and session; identical
 * times or values are never collapsed. Voided cells stay visible but are
 * flagged `voided`/`counted: false` per the shared filter in voiding.ts.
 *
 * A session belongs to the UTC calendar day of its hour slot. Readings are
 * included whole from those sessions, even when a late entry's recorded
 * time crosses midnight past the slot day.
 */

export const DAY_GRAPH_FIELDS: ReadingField[] = ['temp', 'product'];

export type DayGraphPoint = {
  field: ReadingField;
  kind: 'value' | 'empty';
  /** Temperature for value points; null for empty points. */
  value: number | null;
  /** Normalized ISO recorded time of the history entry. */
  recordedAt: string;
  timeMs: number;
  sessionId: string;
  accountId: string;
  hourSlot: string;
  voided: boolean;
  /** True only for value points that are not voided. */
  counted: boolean;
};

/** One decrypted session handed to the day-graph merge. */
export type DayGraphSession = {
  sessionId: string;
  accountId: string;
  hourSlot: string;
  payload: SessionPayload;
  /** Current void annotations for this session, joined at presentation. */
  voids?: readonly VoidAnnotation[];
};

export type DayGraphBounds = {
  minTimeMs: number;
  maxTimeMs: number;
  minValue: number;
  maxValue: number;
};

/** UTC calendar day (`YYYY-MM-DD`) of an ISO timestamp, or null when invalid. */
export function utcDayKey(value: string): string | null {
  const timeMs = Date.parse(value);
  if (Number.isNaN(timeMs)) return null;
  return new Date(timeMs).toISOString().slice(0, 10);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local calendar day (`YYYY-MM-DD`) of an instant, or null when invalid. */
export function localDayKey(value: string): string | null {
  const timeMs = Date.parse(value);
  if (Number.isNaN(timeMs)) return null;
  const date = new Date(timeMs);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Strict `YYYY-MM-DD` check against the local calendar (no Feb 30). */
export function isValidLocalDay(day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(year, month - 1, date);
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === date;
}

/** Parse a `YYYY-MM-DD` date input as local midnight, or null when not a real date. */
export function parseLocalDateInput(day: string): number | null {
  if (!isValidLocalDay(day)) return null;
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date).getTime();
}

/** Half-open local-day range [from midnight, day after to midnight), or null when invalid/reversed. */
export function localDateRangeToMs(fromValue: string, toValue: string): { fromMs: number; toMs: number } | null {
  const fromMs = parseLocalDateInput(fromValue);
  const toStartMs = parseLocalDateInput(toValue);
  if (fromMs === null || toStartMs === null) return null;
  const [year, month, date] = toValue.split('-').map(Number);
  const toMs = new Date(year, month - 1, date + 1).getTime();
  return toMs > fromMs ? { fromMs, toMs } : null;
}

/**
 * UTC-aligned hour-slot starts (ISO) falling on one local calendar day,
 * in order. Whole-hour offsets give the familiar 24 slots; half-hour
 * offsets start at :30 past UTC; DST days give 23/25.
 */
export function localDayHourSlots(day: string): string[] {
  if (!isValidLocalDay(day)) return [];
  const [year, month, date] = day.split('-').map(Number);
  const startMs = new Date(year, month - 1, date).getTime();
  const endMs = new Date(year, month - 1, date + 1).getTime();
  const slots: string[] = [];
  for (let ms = Math.ceil(startMs / 3_600_000) * 3_600_000; ms < endMs; ms += 3_600_000) {
    slots.push(new Date(ms).toISOString());
  }
  return slots;
}

/** `YYYY-MM-DD HH:MM` in local time for display. */
export function formatLocalDateTime(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Strict `YYYY-MM-DD` check, including real calendar dates (no Feb 30). */
export function isValidUtcDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/**
 * Every reading (temp and product history entries) for `row` (1-50) across
 * all sessions whose hour slot falls on UTC `day`, merged from every
 * recorder and sorted by recorded time. Returns [] for an invalid day or
 * row. Malformed history entries (bad time, non-finite value, unknown
 * state) are skipped rather than failing the whole graph. A repeated
 * session id is counted once (first occurrence wins); distinct sessions
 * from two recorders are both kept even at identical times.
 */
export function buildDayGraphReadings(
  sessions: readonly DayGraphSession[],
  options: { day: string; row: number },
): DayGraphPoint[] {
  if (!isValidLocalDay(options.day)) return [];
  if (!Number.isInteger(options.row) || options.row < 1 || options.row > 50) return [];

  const seenSessionIds = new Set<string>();
  const collected: Array<DayGraphPoint & { seq: number }> = [];
  let seq = 0;

  for (const session of sessions) {
    if (!session.sessionId || seenSessionIds.has(session.sessionId)) continue;
    seenSessionIds.add(session.sessionId);
    if (localDayKey(session.hourSlot) !== options.day) continue;
    const row = session.payload?.rows?.find(candidate => candidate?.number === options.row);
    if (!row) continue;
    const voids = voidKeySet(session.voids);
    for (const field of DAY_GRAPH_FIELDS) {
      const cell = row[field];
      const voided = isVoided(voids, options.row, field);
      for (const change of cell?.history ?? []) {
        if (!change || typeof change.recordedAt !== 'string') continue;
        const timeMs = Date.parse(change.recordedAt);
        if (Number.isNaN(timeMs)) continue;
        const recordedAt = new Date(timeMs).toISOString();
        if (change.state === 'value') {
          if (typeof change.value !== 'number' || !Number.isFinite(change.value)) continue;
          collected.push({
            field, kind: 'value', value: change.value, recordedAt, timeMs,
            sessionId: session.sessionId, accountId: session.accountId,
            hourSlot: session.hourSlot, voided, counted: !voided, seq: seq++,
          });
        } else if (change.state === 'empty') {
          collected.push({
            field, kind: 'empty', value: null, recordedAt, timeMs,
            sessionId: session.sessionId, accountId: session.accountId,
            hourSlot: session.hourSlot, voided, counted: false, seq: seq++,
          });
        }
      }
    }
  }

  collected.sort((a, b) =>
    a.timeMs - b.timeMs ||
    (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0) ||
    (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0) ||
    DAY_GRAPH_FIELDS.indexOf(a.field) - DAY_GRAPH_FIELDS.indexOf(b.field) ||
    a.seq - b.seq);
  return collected.map(({ seq: _seq, ...point }) => point);
}

/** Points of one field in recorded-time order (input order preserved). */
export function dayGraphFieldPoints(points: readonly DayGraphPoint[], field: ReadingField): DayGraphPoint[] {
  return points.filter(point => point.field === field);
}

/**
 * Axis bounds over the given points. Time bounds span every point; value
 * bounds span value points only (empty points have no temperature).
 * Returns null when there are no value points to plot.
 */
export function dayGraphBounds(points: readonly DayGraphPoint[]): DayGraphBounds | null {
  let minTimeMs = Number.POSITIVE_INFINITY;
  let maxTimeMs = Number.NEGATIVE_INFINITY;
  let minValue = Number.POSITIVE_INFINITY;
  let maxValue = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    minTimeMs = Math.min(minTimeMs, point.timeMs);
    maxTimeMs = Math.max(maxTimeMs, point.timeMs);
    if (point.kind === 'value' && point.value !== null) {
      minValue = Math.min(minValue, point.value);
      maxValue = Math.max(maxValue, point.value);
    }
  }
  if (!Number.isFinite(minValue)) return null;
  return { minTimeMs, maxTimeMs, minValue, maxValue };
}
