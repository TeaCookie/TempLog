/**
 * Pure helpers for the manager weekly recorder-assignment grid (#120).
 * Dates are store-local calendar dates (YYYY-MM-DD) chosen by the server
 * timezone, never derived from the browser's local date; arithmetic here
 * works on the date string in UTC so no timezone shift can occur.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseUtcDate(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = parseUtcDate(value);
  return !Number.isNaN(parsed.getTime()) && formatUtcDate(parsed) === value;
}

/** Add (or subtract, with a negative count) whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const parsed = parseUtcDate(date);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return formatUtcDate(parsed);
}

/** Monday of the week containing the date (ISO week start). */
export function weekStartForDate(date: string): string {
  const parsed = parseUtcDate(date);
  // getUTCDay: Sunday 0 ... Saturday 6. Monday-based offset: Mon 0 ... Sun 6.
  const offset = (parsed.getUTCDay() + 6) % 7;
  return addDays(date, -offset);
}

/** The seven dates of the week starting at the given Monday. */
export function weekDates(weekStart: string): string[] {
  return [...Array(7).keys()].map(index => addDays(weekStart, index));
}

export function assignmentCellKey(date: string, hour: number): string {
  return `${date}:${hour}`;
}

/** Parse a cell key back, or null when it is not a valid date/hour cell. */
export function parseAssignmentCellKey(key: string): { date: string; hour: number } | null {
  const separator = key.lastIndexOf(':');
  if (separator <= 0) return null;
  const date = key.slice(0, separator);
  const hour = Number(key.slice(separator + 1));
  if (!isValidCalendarDate(date) || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return { date, hour };
}

/**
 * Group selected cells by date for one batched PUT per date. Hours are
 * sorted; invalid keys are ignored.
 */
export function groupSelectedCellsByDate(selected: Iterable<string>): Map<string, number[]> {
  const byDate = new Map<string, Set<number>>();
  for (const key of selected) {
    const cell = parseAssignmentCellKey(key);
    if (!cell) continue;
    const hours = byDate.get(cell.date) ?? new Set<number>();
    hours.add(cell.hour);
    byDate.set(cell.date, hours);
  }
  return new Map([...byDate.entries()].map(([date, hours]) => [date, [...hours].sort((a, b) => a - b)]));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "8 Dec" from the date string itself, so no timezone conversion can shift the day. */
export function formatGridDate(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS[(month ?? 1) - 1]}`;
}
