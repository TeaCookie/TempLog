// Manager backfill of wholly missed hours from paper (issue #145).
//
// Pure payload/eligibility rules shared by the manager form and the
// hourly view. The server owns eligibility enforcement (manager-only,
// whole past hour inside retention, no session for the slot for any
// account); this module mirrors the same slot rules client-side so the
// form can refuse bad input before encrypting, and builds the encrypted
// payload: every cell is timestamped exactly at the hour-slot start, so
// a backfill never beats a normal in-hour recording in the frozen
// latest-recordedAt-per-cell merge (hourly view and print), while taking
// effect for the wholly missed hours it exists for.

import { HISTORY_RETENTION_MS, parseUtcDateInput } from './history-graph.js';
import { hourStartIso, hourSlotsForUtcDay } from './hourly-view.js';
import type {
  ReadingField,
  SessionBackfillProvenance,
  SessionCell,
  SessionPayload,
} from './voiding.js';

export const BACKFILL_ROW_COUNT = 50;
export const BACKFILL_FIELDS: ReadingField[] = ['temp', 'product'];

export type BackfillCellInput =
  | { kind: 'value'; value: number }
  | { kind: 'empty' }
  | { kind: 'not-recorded' };

export type BackfillRowInput = {
  temp: BackfillCellInput;
  product: BackfillCellInput;
};

/** Parse one manual cell entry: blank means not recorded, else a finite number. */
export function parseBackfillCellInput(raw: string): number | null | 'invalid' {
  const entered = raw.trim();
  if (!entered) return null;
  const value = Number(entered.replace(',', '.'));
  return Number.isFinite(value) ? value : 'invalid';
}

function payloadCell(input: BackfillCellInput, readingTime: string): SessionCell {
  if (input.kind === 'value') {
    return {
      state: 'value',
      value: input.value,
      history: [{ state: 'value', value: input.value, recordedAt: readingTime }],
    };
  }
  if (input.kind === 'empty') {
    return { state: 'empty', history: [{ state: 'empty', recordedAt: readingTime }] };
  }
  return { state: 'not-recorded', history: [] };
}

/**
 * Build the session payload for one backfilled hour. `hourSlot` must be a
 * whole UTC hour; every recorded cell is registered at exactly that
 * instant (`readingTime`), regardless of when the paper readings happened.
 */
export function buildBackfillPayload(args: {
  hourSlot: string;
  rows: readonly BackfillRowInput[];
  enteredByManagerUid: string;
  entryTime: string;
  enteredForRecorderUid?: string;
  note?: string;
}): SessionPayload {
  const readingTime = hourStartIso(args.hourSlot);
  if (!readingTime || readingTime !== new Date(args.hourSlot).toISOString()) {
    throw new Error('Backfill hour slot must be a whole hour.');
  }
  if (!args.enteredByManagerUid) throw new Error('Backfill requires the entering manager.');
  if (args.rows.length !== BACKFILL_ROW_COUNT) {
    throw new Error(`Backfill requires ${BACKFILL_ROW_COUNT} rows.`);
  }
  const backfill: SessionBackfillProvenance = {
    backfilledFromPaper: true,
    readingTime,
    entryTime: args.entryTime,
    enteredByManagerUid: args.enteredByManagerUid,
    ...(args.enteredForRecorderUid ? { enteredForRecorderUid: args.enteredForRecorderUid } : {}),
    ...(args.note?.trim() ? { note: args.note.trim() } : {}),
  };
  return {
    version: 1,
    hourSlot: readingTime,
    rows: args.rows.map((row, index) => ({
      number: index + 1,
      temp: payloadCell(row.temp, readingTime),
      product: payloadCell(row.product, readingTime),
    })),
    backfill,
  };
}

/** The provenance of a payload, or null when it is not a well-formed backfill. */
export function backfillProvenanceOf(payload: SessionPayload): SessionBackfillProvenance | null {
  const backfill = payload.backfill;
  if (!backfill || backfill.backfilledFromPaper !== true) return null;
  if (typeof backfill.readingTime !== 'string' || Number.isNaN(Date.parse(backfill.readingTime))) return null;
  if (typeof backfill.entryTime !== 'string' || Number.isNaN(Date.parse(backfill.entryTime))) return null;
  if (typeof backfill.enteredByManagerUid !== 'string' || !backfill.enteredByManagerUid) return null;
  return backfill;
}

export function isBackfilledPayload(payload: SessionPayload): boolean {
  return backfillProvenanceOf(payload) !== null;
}

/** Map of hour-slot ISO -> provenance for every backfilled session among `payloads`. */
export function backfillProvenanceByHourSlot(
  sessions: readonly { hourSlot: string; payload: SessionPayload }[],
): Map<string, SessionBackfillProvenance> {
  const bySlot = new Map<string, SessionBackfillProvenance>();
  for (const session of sessions) {
    const slot = hourStartIso(session.hourSlot ?? session.payload.hourSlot);
    const provenance = backfillProvenanceOf(session.payload);
    if (slot && provenance) bySlot.set(slot, provenance);
  }
  return bySlot;
}

export type BackfillSlotRejection =
  | 'invalid-hour-slot'
  | 'hour-slot-in-future'
  | 'hour-slot-out-of-retention';

export type BackfillSlotValidation =
  | { ok: true; hourSlot: string }
  | { ok: false; code: BackfillSlotRejection; message: string };

/**
 * Client-side mirror of the server slot rules: a whole UTC hour, already
 * past (the current hour is not backfillable), inside the 90-day
 * retention window. The server re-validates everything.
 */
export function validateBackfillHourSlot(hourSlot: string, now: Date = new Date()): BackfillSlotValidation {
  const ms = Date.parse(hourSlot);
  if (Number.isNaN(ms)) {
    return { ok: false, code: 'invalid-hour-slot', message: 'Pick a valid date and hour.' };
  }
  const startIso = hourStartIso(hourSlot);
  if (!startIso || startIso !== new Date(ms).toISOString()) {
    return { ok: false, code: 'invalid-hour-slot', message: 'Backfill only accepts a whole hour.' };
  }
  const currentHourMs = Math.floor(now.getTime() / (60 * 60 * 1000)) * (60 * 60 * 1000);
  if (ms >= currentHourMs) {
    return { ok: false, code: 'hour-slot-in-future', message: 'Only a past hour can be backfilled.' };
  }
  if (ms < now.getTime() - HISTORY_RETENTION_MS) {
    return { ok: false, code: 'hour-slot-out-of-retention', message: 'That hour is outside the 90-day retention window.' };
  }
  return { ok: true, hourSlot: startIso };
}

/** True when any existing session already covers this hour slot (any account). */
export function hourSlotHasSession(existingHourSlots: Iterable<string>, hourSlot: string): boolean {
  const slot = hourStartIso(hourSlot);
  if (!slot) return false;
  for (const existing of existingHourSlots) {
    if (hourStartIso(existing) === slot) return true;
  }
  return false;
}

export type MissingHourOption = { hourSlot: string; label: string; hasSession: boolean };

/** The 24 slots of one UTC day with session presence, for the missing-hour picker. */
export function hourOptionsForUtcDay(day: string, existingHourSlots: Iterable<string>): MissingHourOption[] {
  if (parseUtcDateInput(day) === null) {
    throw new Error(`Invalid UTC day: ${day}`);
  }
  const existing = new Set<string>();
  for (const slot of existingHourSlots) {
    const floored = hourStartIso(slot);
    if (floored) existing.add(floored);
  }
  return hourSlotsForUtcDay(day).map((hourSlot, index) => ({
    hourSlot,
    label: `${String(index).padStart(2, '0')}:00`,
    hasSession: existing.has(hourSlot),
  }));
}

/** Human label for hourly-view provenance, e.g. "Backfilled from paper". */
export function formatBackfillProvenance(provenance: SessionBackfillProvenance): string {
  const parts = ['Backfilled from paper'];
  if (provenance.enteredForRecorderUid) parts.push(`for ${provenance.enteredForRecorderUid}`);
  if (provenance.note) parts.push(`— ${provenance.note}`);
  return parts.join(' ');
}
