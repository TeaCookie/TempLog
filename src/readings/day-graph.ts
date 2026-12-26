// Local/UTC calendar-day helpers shared by the readings views
// (Sessions table, History graph, print/export).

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
