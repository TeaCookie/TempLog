// Unit-type limits and highlighting over layout sections (issues #29,
// #168). Unit types are no longer a separate singleton configuration:
// each layout version defines its types alongside its sections, and a
// section's `unitTypeId` picks the type for its row range. Limits
// therefore always resolve from the layout version effective at a
// reading's hour — historical readings keep the limits of their era.
//
// Highlighting is a pure, presentation-layer function over already
// decrypted readings plus the decrypted layout versions and the
// current void set from voiding.ts: voided readings stay visible but
// faded, are never highlighted, and never count as out of range. Rows
// in no section (or before the first layout version) have no type and
// are never highlighted.

import {
  layoutEffectiveAt,
  sectionForRow,
  sortLayoutVersions,
  type LayoutVersion,
  type LimitRange,
  type UnitType,
} from './layouts.js';
import { cellKey, type ReadingField, type SessionCell, type SessionPayload } from './voiding.js';

export type { ReadingField, LimitRange, UnitType };

const LIMIT_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function parseLimit(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Unit type limit ${label} must be a number or null (unbounded).`);
  }
  return value;
}

function parseRange(value: unknown, label: string): LimitRange {
  if (!value || typeof value !== 'object') throw new Error(`Unit type ${label} limits are required.`);
  const range = value as Partial<LimitRange>;
  const min = parseLimit(range.min, `${label} minimum`);
  const max = parseLimit(range.max, `${label} maximum`);
  if (min !== null && max !== null && min > max) {
    throw new Error(`Unit type ${label} minimum limit must not exceed its maximum limit.`);
  }
  return { min, max };
}

/** Parse a form/UI limit entry: blank means unbounded, otherwise a finite number. */
export function parseLimitInput(value: string, label: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!LIMIT_NUMBER.test(trimmed)) throw new Error(`Limit ${label} must be a number, or left blank for no limit.`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`Limit ${label} must be a number, or left blank for no limit.`);
  return parsed;
}

/**
 * Validate unknown unit types (the #29 rules layouts.ts also enforces
 * in its collect-all-errors pass). Returns a normalized copy (trimmed
 * names/ids) or throws with a message the admin can act on.
 */
export function validateUnitTypes(value: unknown): UnitType[] {
  if (!Array.isArray(value)) throw new Error('Unit types must be a list (possibly empty).');
  const ids = new Set<string>();
  const names = new Set<string>();
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`Unit type ${index + 1} is invalid.`);
    const candidate = raw as Partial<UnitType>;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (!id) throw new Error(`Unit type ${index + 1} needs an ID.`);
    if (!name) throw new Error(`Unit type "${id}" needs a name.`);
    if (ids.has(id)) throw new Error(`Duplicate unit type ID "${id}".`);
    ids.add(id);
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate unit type name "${name}".`);
    names.add(name.toLowerCase());
    if (!candidate.limits || typeof candidate.limits !== 'object') {
      throw new Error(`Unit type "${name}" needs temp and product limits.`);
    }
    return {
      id,
      name,
      limits: {
        temp: parseRange(candidate.limits.temp, `"${name}" temp`),
        product: parseRange(candidate.limits.product, `"${name}" product`),
      },
    };
  });
}

/** The unit type with `typeId` in one types list, or undefined. */
export function findUnitType(types: readonly UnitType[], typeId: string): UnitType | undefined {
  return types.find(type => type.id === typeId);
}

/**
 * The unit type governing one recorder row at one instant: the section
 * covering the row in the layout version effective then, resolved to
 * that version's type definition. Undefined before the first version
 * (unless `fallbackToEarliest` resolves pre-first-version instants
 * through the earliest version, as History graph threshold scoring
 * does — matching the print-grid fallback in #177), for gap rows,
 * and for dangling type ids.
 */
export function unitTypeForRow(
  versions: readonly LayoutVersion[],
  rowNumber: number,
  hourSlot: string,
  options?: { fallbackToEarliest?: boolean },
): UnitType | undefined {
  const layout = layoutEffectiveAt(versions, hourSlot)
    ?? (options?.fallbackToEarliest ? sortLayoutVersions(versions)[0] : undefined);
  if (!layout) return undefined;
  const section = sectionForRow(layout, rowNumber);
  if (!section) return undefined;
  return findUnitType(layout.unitTypes, section.unitTypeId);
}

/** The acceptable range for one field of a unit type. */
export function limitsForField(type: UnitType, field: ReadingField): LimitRange {
  return type.limits[field];
}

function hasAnyBound(range: LimitRange): boolean {
  return range.min !== null || range.max !== null;
}

/** True when a value falls outside an inclusive range. Null bounds never exclude. */
export function isValueOutOfRange(value: number, range: LimitRange): boolean {
  if (range.min !== null && value < range.min) return true;
  if (range.max !== null && value > range.max) return true;
  return false;
}

export type ReadingHighlight =
  | 'out-of-range'
  | 'in-range'
  | 'no-limit'
  | 'voided'
  | 'not-a-value';

/**
 * Classify one decrypted cell against a range. Empty and not-recorded
 * cells are never highlighted; a voided cell reports 'voided' so views
 * keep it faded and excluded from every count; a row with no type or
 * a fully unbounded range reports 'no-limit'.
 */
export function highlightForCell(
  cell: Pick<SessionCell, 'state' | 'value'>,
  range: LimitRange | null | undefined,
  voided = false,
): ReadingHighlight {
  if (cell.state !== 'value' || typeof cell.value !== 'number' || !Number.isFinite(cell.value)) {
    return 'not-a-value';
  }
  if (voided) return 'voided';
  if (!range || !hasAnyBound(range)) return 'no-limit';
  return isValueOutOfRange(cell.value, range) ? 'out-of-range' : 'in-range';
}

/**
 * Classify one row's reading: resolve the row's section type through
 * the layout version effective at `hourSlot` and highlight. A row in
 * no section (or before the first version) yields 'no-limit'.
 */
export function highlightForRow(
  versions: readonly LayoutVersion[],
  rowNumber: number,
  hourSlot: string,
  field: ReadingField,
  cell: Pick<SessionCell, 'state' | 'value'>,
  voided = false,
): ReadingHighlight {
  if (cell.state !== 'value' || typeof cell.value !== 'number' || !Number.isFinite(cell.value)) {
    return 'not-a-value';
  }
  if (voided) return 'voided';
  const type = unitTypeForRow(versions, rowNumber, hourSlot);
  if (!type) return 'no-limit';
  return highlightForCell(cell, limitsForField(type, field));
}

export type OutOfRangeReading = {
  row: number;
  field: ReadingField;
  sectionName: string | null;
  unitTypeId: string;
  value: number;
  range: LimitRange;
};

/**
 * Every counted (recorded, not voided) out-of-range reading in one
 * decrypted session, resolved through the layout version effective at
 * the session's hour slot. This is the count seam for session
 * summaries; it runs only on decrypted values in the manager browser.
 */
export function findOutOfRangeReadings(
  payload: SessionPayload,
  versions: readonly LayoutVersion[],
  voids: ReadonlySet<string>,
): OutOfRangeReading[] {
  const layout = layoutEffectiveAt(versions, payload.hourSlot);
  if (!layout) return [];
  const readings: OutOfRangeReading[] = [];
  for (const row of payload.rows) {
    const section = sectionForRow(layout, row.number);
    if (!section) continue;
    const type = findUnitType(layout.unitTypes, section.unitTypeId);
    if (!type) continue;
    for (const field of ['temp', 'product'] as ReadingField[]) {
      const cell = row[field];
      if (highlightForCell(cell, limitsForField(type, field), voids.has(cellKey(row.number, field))) !== 'out-of-range') continue;
      readings.push({
        row: row.number,
        field,
        sectionName: section.name,
        unitTypeId: type.id,
        value: cell.value as number,
        range: limitsForField(type, field),
      });
    }
  }
  return readings;
}

export function countOutOfRangeReadings(
  payload: SessionPayload,
  versions: readonly LayoutVersion[],
  voids: ReadonlySet<string>,
): number {
  return findOutOfRangeReadings(payload, versions, voids).length;
}
