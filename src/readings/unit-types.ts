// Private unit types and highlighted limits (issue #29, spec stories 37/39).
//
// The admin defines named unit types, each with acceptable temperature
// ranges for the temp and product readings, and assigns a type to every
// door by its permanent door ID from the versioned layouts (#28). Because
// assignments are keyed by doorId and never by row number, renumbering a
// layout keeps each door's limits attached to the right door.
//
// The whole configuration is encrypted in the admin browser with the same
// padded envelope as sessions (see session-crypto.ts) before it leaves the
// device. The server stores one opaque encrypted blob behind manager-only
// auth and never receives type names, limits, door assignments, or reading
// values. Recorders have no route to this data at all.
//
// Highlighting is a pure, presentation-layer function over already
// decrypted readings. Views (#25 exact day graph, #26 hourly view, and the
// admin session list here) supply the doorId for a row through a
// DoorIdResolver backed by the #28 layouts, plus the current void set from
// voiding.ts: voided readings stay visible but faded, are never
// highlighted, and never count as out of range.

import {
  decryptSession,
  encryptSession,
  type EncryptedSessionV2,
  type SessionKeyRecipient,
  type WrapSelector,
} from './session-crypto.js';
import { cellKey, type ReadingField, type SessionCell, type SessionPayload } from './voiding.js';

export type { ReadingField };

/** Acceptable range for one reading field. A null bound means unbounded. */
export type LimitRange = { min: number | null; max: number | null };

export type UnitType = {
  id: string;
  name: string;
  limits: { temp: LimitRange; product: LimitRange };
};

/**
 * The private unit-types configuration. `doorTypes` maps a permanent
 * doorId (#28) to a unit type ID. Door IDs are opaque to this module:
 * only the admin layouts assign them, and renumbering rows never changes
 * a doorId.
 */
export type UnitTypesConfig = {
  version: 1;
  types: UnitType[];
  doorTypes: Record<string, string>;
};

/** The encrypted configuration as stored server-side (opaque to the server). */
export type EncryptedUnitTypesConfig = EncryptedSessionV2;

/**
 * Resolves the permanent doorId for a decrypted row at a session hour
 * slot. Supplied by the #28 versioned layouts; until a layout mapping is
 * available it returns undefined and no reading is highlighted.
 */
export type DoorIdResolver = (rowNumber: number, hourSlot: string) => string | undefined;

export function emptyUnitTypesConfig(): UnitTypesConfig {
  return { version: 1, types: [], doorTypes: {} };
}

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
 * Validate an unknown value as a unit-types configuration. Returns a
 * normalized copy (trimmed names/ids, plain-object doorTypes) or throws
 * with a message the admin can act on. Validation runs before encryption
 * and again after decryption, so a tampered or malformed blob can never
 * reach the highlighting code.
 */
export function validateUnitTypesConfig(value: unknown): UnitTypesConfig {
  if (!value || typeof value !== 'object') throw new Error('Unit types configuration is required.');
  const config = value as Partial<UnitTypesConfig>;
  if (config.version !== 1) throw new Error('Unsupported unit types configuration version.');
  if (!Array.isArray(config.types)) throw new Error('Unit types must be a list (possibly empty).');
  if (!config.doorTypes || typeof config.doorTypes !== 'object' || Array.isArray(config.doorTypes)) {
    throw new Error('Door type assignments are required.');
  }
  const typeIds = new Set<string>();
  const types: UnitType[] = config.types.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`Unit type ${index + 1} is invalid.`);
    const candidate = raw as Partial<UnitType>;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (!id) throw new Error(`Unit type ${index + 1} needs an ID.`);
    if (!name) throw new Error(`Unit type "${id}" needs a name.`);
    if (typeIds.has(id)) throw new Error(`Duplicate unit type ID "${id}".`);
    typeIds.add(id);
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
  const doorTypes: Record<string, string> = {};
  for (const [doorId, typeId] of Object.entries(config.doorTypes)) {
    const trimmedDoorId = doorId.trim();
    if (!trimmedDoorId) throw new Error('A door assignment has an empty door ID.');
    if (typeof typeId !== 'string' || !typeIds.has(typeId)) {
      throw new Error(`Door "${trimmedDoorId}" is assigned to an unknown unit type.`);
    }
    doorTypes[trimmedDoorId] = typeId;
  }
  return { version: 1, types, doorTypes };
}

/** Encrypt a validated configuration for the given manager recipients (fixed-size padded envelope). */
export async function encryptUnitTypesConfig(
  config: UnitTypesConfig,
  recipients: SessionKeyRecipient[],
): Promise<EncryptedUnitTypesConfig> {
  return encryptSession(validateUnitTypesConfig(config), recipients);
}

/** Decrypt and validate a stored configuration with a manager private key. */
export async function decryptUnitTypesConfig(
  envelope: EncryptedUnitTypesConfig,
  privateKeyPem: string,
  selector?: WrapSelector,
): Promise<UnitTypesConfig> {
  const decrypted = await decryptSession(envelope, privateKeyPem, selector);
  return validateUnitTypesConfig(decrypted);
}

export function findUnitType(config: UnitTypesConfig, typeId: string): UnitType | undefined {
  return config.types.find(type => type.id === typeId);
}

/** The unit type assigned to a doorId, or undefined when the door has no assignment. */
export function unitTypeForDoor(config: UnitTypesConfig, doorId: string): UnitType | undefined {
  const typeId = config.doorTypes[doorId];
  return typeId ? findUnitType(config, typeId) : undefined;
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
 * keep it faded and excluded from every count; a door with no type or a
 * fully unbounded range reports 'no-limit'.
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
 * Classify one row's reading: resolve the row to its permanent doorId
 * (#28 layouts), look up that door's unit type limits, and highlight.
 * An unresolved door or unassigned doorId yields 'no-limit'.
 */
export function highlightForRow(
  config: UnitTypesConfig,
  resolveDoorId: DoorIdResolver,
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
  const doorId = resolveDoorId(rowNumber, hourSlot);
  if (!doorId) return 'no-limit';
  const type = unitTypeForDoor(config, doorId);
  if (!type) return 'no-limit';
  return highlightForCell(cell, limitsForField(type, field));
}

export type OutOfRangeReading = {
  row: number;
  field: ReadingField;
  doorId: string;
  unitTypeId: string;
  value: number;
  range: LimitRange;
};

/**
 * Every counted (recorded, not voided) out-of-range reading in one
 * decrypted session. This is the count seam for session summaries and
 * for the #33 new-upload alerts: it runs only on decrypted values in the
 * admin browser, never on the server.
 */
export function findOutOfRangeReadings(
  payload: SessionPayload,
  config: UnitTypesConfig,
  resolveDoorId: DoorIdResolver,
  voids: ReadonlySet<string>,
): OutOfRangeReading[] {
  const readings: OutOfRangeReading[] = [];
  for (const row of payload.rows) {
    const doorId = resolveDoorId(row.number, payload.hourSlot);
    if (!doorId) continue;
    const type = unitTypeForDoor(config, doorId);
    if (!type) continue;
    for (const field of ['temp', 'product'] as ReadingField[]) {
      const cell = row[field];
      if (highlightForCell(cell, limitsForField(type, field), voids.has(cellKey(row.number, field))) !== 'out-of-range') continue;
      readings.push({
        row: row.number,
        field,
        doorId,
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
  config: UnitTypesConfig,
  resolveDoorId: DoorIdResolver,
  voids: ReadonlySet<string>,
): number {
  return findOutOfRangeReadings(payload, config, resolveDoorId, voids).length;
}
