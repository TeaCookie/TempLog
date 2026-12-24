// Hourly view (#26): latest reading per hour, with missed hours as gaps.
//
// Consumes the same decrypted session payloads as the exact view (#25) —
// no server endpoints are added. Exact view shows every history entry;
// hourly collapses each hour slot to its latest entry and leaves hours
// with no reading as gaps so missed rounds stay visible (spec Section 8.3).
//
// Hour buckets are session slots, not `recordedAt` hours: a session's slot
// is the hour it covers (previous-hour rounds land in the earlier slot),
// and readings recorded late still belong to that slot. Within a slot the
// latest entry wins: sessions from two recorders in the same slot compete
// on `recordedAt`, and same-instant ties go to the later history position.
//
// Empty is distinct from missed: a cell whose latest entry is 'empty'
// (for product, the intentional empty-cooler mark) yields an 'empty'
// point, while a missing session, a missing row, or a not-recorded cell
// yields a 'gap'. Void state joins per (session, row, field) exactly as in
// voiding.ts: a voided latest reading stays visible as a voided point and
// never counts numerically (`isCountedHourlyPoint`).

import {
  isVoided,
  type CellChange,
  type ReadingField,
  type SessionBackfillProvenance,
  type SessionPayload,
} from './voiding.js';
import { backfillProvenanceOf } from './backfill.js';

export type HourlySessionInput = {
  sessionId: string;
  /** Server hour slot for the session; equals `payload.hourSlot` after load validation. */
  hourSlot: string;
  payload: SessionPayload;
  /** Current void set for this session (`voidKeySet(...)`); absent means nothing voided. */
  voids?: ReadonlySet<string>;
};

export type HourlyPoint =
  | { kind: 'value'; hourSlot: string; recordedAt: string; value: number; voided: boolean; sessionId: string }
  | { kind: 'empty'; hourSlot: string; recordedAt: string; voided: boolean; sessionId: string }
  | { kind: 'gap'; hourSlot: string };

export type HourlyRow = {
  hourSlot: string;
  temp: HourlyPoint;
  product: HourlyPoint;
  /** True when a backfilled-from-paper session covers this hour (#145). */
  backfilled: boolean;
  /** Backfill provenance for this hour, when `backfilled` (#145). */
  backfill?: SessionBackfillProvenance;
};

const HOUR_MS = 60 * 60 * 1000;

/** Floor an instant to its UTC hour-slot start as ISO, or null when unparseable. */
export function hourStartIso(instant: string): string | null {
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return null;
  return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();
}

/** Consecutive hourly slot starts from `start` to `endInclusive`, both floored. */
export function enumerateHourSlots(start: string, endInclusive: string): string[] {
  const startIso = hourStartIso(start);
  const endIso = hourStartIso(endInclusive);
  if (!startIso || !endIso) return [];
  const slots: string[] = [];
  for (let ms = Date.parse(startIso); ms <= Date.parse(endIso); ms += HOUR_MS) {
    slots.push(new Date(ms).toISOString());
  }
  return slots;
}

/** The 24 UTC hour slots of one `YYYY-MM-DD` day, in order. */
export function hourSlotsForUtcDay(day: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Invalid UTC day: ${day}`);
  const startMs = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(startMs) || new Date(startMs).toISOString().slice(0, 10) !== day) {
    throw new Error(`Invalid UTC day: ${day}`);
  }
  return Array.from({ length: 24 }, (_, index) => new Date(startMs + index * HOUR_MS).toISOString());
}

/** Consecutive slots covering every input session, earliest to latest inclusive. */
export function hourlyAxis(sessions: readonly HourlySessionInput[]): string[] {
  const slots = sessions
    .map(session => hourStartIso(session.hourSlot))
    .filter((slot): slot is string => slot !== null)
    .sort();
  if (!slots.length) return [];
  return enumerateHourSlots(slots[0], slots[slots.length - 1]);
}

type Candidate = {
  change: CellChange;
  recordedAtMs: number;
  historyIndex: number;
  voided: boolean;
  sessionId: string;
};

function latestCandidate(
  sessions: readonly HourlySessionInput[],
  rowNumber: number,
  field: ReadingField,
  hourSlot: string,
): Candidate | null {
  let best: Candidate | null = null;
  for (const session of sessions) {
    if (hourStartIso(session.hourSlot) !== hourSlot) continue;
    const row = session.payload.rows.find(candidateRow => candidateRow.number === rowNumber);
    const cell = row?.[field];
    if (!cell) continue;
    const voided = session.voids ? isVoided(session.voids, rowNumber, field) : false;
    cell.history.forEach((change, historyIndex) => {
      const recordedAtMs = Date.parse(change.recordedAt);
      if (Number.isNaN(recordedAtMs)) return;
      if (!best || recordedAtMs > best.recordedAtMs ||
        (recordedAtMs === best.recordedAtMs && historyIndex > best.historyIndex)) {
        best = { change, recordedAtMs, historyIndex, voided, sessionId: session.sessionId };
      }
    });
  }
  return best;
}

function toPoint(candidate: Candidate | null, hourSlot: string): HourlyPoint {
  if (!candidate) return { kind: 'gap', hourSlot };
  if (candidate.change.state === 'value') {
    return {
      kind: 'value', hourSlot, recordedAt: candidate.change.recordedAt,
      value: candidate.change.value, voided: candidate.voided, sessionId: candidate.sessionId,
    };
  }
  return {
    kind: 'empty', hourSlot, recordedAt: candidate.change.recordedAt,
    voided: candidate.voided, sessionId: candidate.sessionId,
  };
}

/**
 * Hourly series for one recorder row across `hourSlots`: the latest reading
 * per hour per field, with missed hours as gaps (`kind: 'gap'`). Omitting
 * `hourSlots` spans the earliest to latest input session inclusive, so
 * empty input yields no rows; pass an explicit axis (for example
 * `hourSlotsForUtcDay`) to show a whole day including leading missed hours.
 */
export function buildHourlySeries(
  sessions: readonly HourlySessionInput[],
  rowNumber: number,
  hourSlots?: readonly string[],
): HourlyRow[] {
  if (!Number.isInteger(rowNumber) || rowNumber < 1) {
    throw new RangeError(`Hourly view row must be a positive integer, got ${rowNumber}.`);
  }
  const axis = (hourSlots ?? hourlyAxis(sessions))
    .map(slot => hourStartIso(slot))
    .filter((slot): slot is string => slot !== null);
  // Backfill provenance is a property of the hour column (#145): any
  // backfilled session in the slot highlights the column, whichever row
  // is being viewed. Provenance stays in this hourly view only.
  const backfillBySlot = new Map<string, SessionBackfillProvenance>();
  for (const session of sessions) {
    const slot = hourStartIso(session.hourSlot);
    const provenance = backfillProvenanceOf(session.payload);
    if (slot && provenance) backfillBySlot.set(slot, provenance);
  }
  return axis.map(hourSlot => {
    const backfill = backfillBySlot.get(hourSlot);
    return {
      hourSlot,
      temp: toPoint(latestCandidate(sessions, rowNumber, 'temp', hourSlot), hourSlot),
      product: toPoint(latestCandidate(sessions, rowNumber, 'product', hourSlot), hourSlot),
      backfilled: backfill !== undefined,
      ...(backfill ? { backfill } : {}),
    };
  });
}

/** True when the point is a recorded value that counts numerically (not voided). */
export function isCountedHourlyPoint(point: HourlyPoint): boolean {
  return point.kind === 'value' && !point.voided;
}

/** Display label mirroring the exact view: value, `Empty`, or `Gap (missed)`. */
export function formatHourlyPoint(point: HourlyPoint): string {
  if (point.kind === 'gap') return 'Gap (missed)';
  const label = point.kind === 'value' ? `${point.value} °C` : 'Empty';
  return point.voided ? `${label} (void, excluded)` : label;
}
