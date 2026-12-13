// Versioned layouts with permanent door IDs and housing grouping (issue
// #28, spec user stories 34 and 37-38).
//
// A layout version is a point-in-time, admin-private mapping from recorder
// row numbers (1-50) to permanent door IDs, grouped by housing. Versions
// carry `effectiveFrom` dates: the version in effect at a session's hour
// slot decides which door a row meant at that time. Renumbering a door is
// a new version that maps the same permanent doorId to a different row, so
// readings recorded before the change stay on the correct door and
// readings after it resolve through the new mapping.
//
// Frozen contract for sibling issues (#27 housing grouping graphs, #29
// unit types and limits, #34 export):
// - `Door.doorId` and `Door.housingId` / `Housing.housingId` are the
//   permanent identities. Row numbers are present-day labels only and are
//   never used as history keys.
// - `LayoutVersion.rowToDoor` is the effective-dated row -> door mapping.
// - Annotating rows with `annotateSessionRows` adds `doorId`,
//   `housingId`, `doorLabel`, `housingLabel`, `unitTypeId` and
//   `layoutVersion` (all null when unresolved) to each row. Graph, limit
//   and export code should consume these fields, never raw row numbers,
//   for anything door-related.
// - `groupByHousing` groups annotated items by `housingId` for graphs.
// - `Door.unitTypeId` is an optional forward seam for #29 limits; layout
//   validation only requires it to be a non-empty string when present.
//
// Layout plaintext is encrypted before it leaves the manager browser (see
// layout-store.ts) and is never sent to recorders: the server store is
// manager-only and holds opaque fixed-size envelopes.

export const LAYOUT_ROW_COUNT = 50;

export type Housing = {
  housingId: string;
  label: string;
};

export type Door = {
  doorId: string;
  label: string;
  housingId: string;
  unitTypeId?: string;
};

export type RowDoorMapping = {
  row: number;
  doorId: string;
};

export type LayoutVersion = {
  version: 1;
  layoutVersion: number;
  effectiveFrom: string;
  housings: Housing[];
  doors: Door[];
  rowToDoor: RowDoorMapping[];
};

export type ResolvedDoor = {
  row: number;
  doorId: string;
  housingId: string;
  doorLabel: string;
  housingLabel: string;
  unitTypeId: string | null;
  layoutVersion: number;
};

export type LayoutAnnotation = {
  doorId: string | null;
  housingId: string | null;
  doorLabel: string | null;
  housingLabel: string | null;
  unitTypeId: string | null;
  layoutVersion: number | null;
};

/** Permanent ID for a newly created housing. IDs are never reused for a different housing. */
export function createHousingId(): string {
  return globalThis.crypto.randomUUID();
}

/** Permanent ID for a newly created door. IDs are never reused for a different door. */
export function createDoorId(): string {
  return globalThis.crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
}

function parseInstant(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

/**
 * Totally-ordered validation of one layout version. Returns every problem
 * found (empty when valid) so an admin form can show them all at once.
 * Referential integrity is enforced inside the version: every door names
 * a known housing, every mapped row names a known door, each row maps at
 * most once, and each door occupies at most one row at a time.
 */
export function layoutVersionErrors(candidate: unknown): string[] {
  if (!isRecord(candidate)) return ['Layout must be an object.'];
  const errors: string[] = [];
  if (candidate.version !== 1) errors.push('Layout version must be 1.');
  if (typeof candidate.layoutVersion !== 'number' || !Number.isInteger(candidate.layoutVersion) || candidate.layoutVersion < 1) {
    errors.push('layoutVersion must be a positive integer.');
  }
  if (Number.isNaN(parseInstant(candidate.effectiveFrom))) {
    errors.push('effectiveFrom must be a valid date string.');
  }

  const housingIds = new Set<string>();
  if (!Array.isArray(candidate.housings)) {
    errors.push('housings must be an array.');
  } else {
    candidate.housings.forEach((housing, index) => {
      if (!isRecord(housing)) { errors.push(`housings[${index}] must be an object.`); return; }
      if (!validId(housing.housingId)) errors.push(`housings[${index}].housingId must be a non-empty string.`);
      else if (housingIds.has(housing.housingId)) errors.push(`Duplicate housingId "${housing.housingId}".`);
      else housingIds.add(housing.housingId);
      if (!validLabel(housing.label)) errors.push(`housings[${index}].label must be a non-empty string.`);
    });
  }

  const doorIds = new Set<string>();
  if (!Array.isArray(candidate.doors)) {
    errors.push('doors must be an array.');
  } else {
    candidate.doors.forEach((door, index) => {
      if (!isRecord(door)) { errors.push(`doors[${index}] must be an object.`); return; }
      if (!validId(door.doorId)) errors.push(`doors[${index}].doorId must be a non-empty string.`);
      else if (doorIds.has(door.doorId)) errors.push(`Duplicate doorId "${door.doorId}".`);
      else doorIds.add(door.doorId);
      if (!validLabel(door.label)) errors.push(`doors[${index}].label must be a non-empty string.`);
      if (!validId(door.housingId) || !housingIds.has(door.housingId)) {
        errors.push(`doors[${index}].housingId must name a known housing.`);
      }
      if (door.unitTypeId !== undefined && !validId(door.unitTypeId)) {
        errors.push(`doors[${index}].unitTypeId must be a non-empty string when present.`);
      }
    });
  }

  if (!Array.isArray(candidate.rowToDoor)) {
    errors.push('rowToDoor must be an array.');
  } else {
    const rows = new Set<number>();
    const mappedDoors = new Set<string>();
    candidate.rowToDoor.forEach((mapping, index) => {
      if (!isRecord(mapping)) { errors.push(`rowToDoor[${index}] must be an object.`); return; }
      const row = mapping.row;
      if (typeof row !== 'number' || !Number.isInteger(row) || row < 1 || row > LAYOUT_ROW_COUNT) {
        errors.push(`rowToDoor[${index}].row must be an integer between 1 and ${LAYOUT_ROW_COUNT}.`);
      } else if (rows.has(row)) {
        errors.push(`Row ${row} is mapped more than once.`);
      } else rows.add(row);
      if (!validId(mapping.doorId) || !doorIds.has(mapping.doorId)) {
        errors.push(`rowToDoor[${index}].doorId must name a known door.`);
      } else if (mappedDoors.has(mapping.doorId)) {
        errors.push(`Door "${mapping.doorId}" is mapped to more than one row.`);
      } else mappedDoors.add(mapping.doorId);
    });
  }
  return errors;
}

export function assertValidLayoutVersion(candidate: unknown): asserts candidate is LayoutVersion {
  const errors = layoutVersionErrors(candidate);
  if (errors.length) throw new Error(errors.join(' '));
}

/**
 * Validate a whole layout history: every version valid on its own, no
 * duplicate `layoutVersion`, and `effectiveFrom` strictly increasing in
 * `layoutVersion` order so each instant has exactly one version in
 * effect. Door and housing IDs may appear, be relabelled or retire
 * across versions; that is how renumbering and regrouping are expressed.
 */
export function layoutHistoryErrors(versions: readonly unknown[]): string[] {
  const errors: string[] = [];
  const valid: LayoutVersion[] = [];
  versions.forEach((version, index) => {
    const versionErrors = layoutVersionErrors(version);
    if (versionErrors.length) errors.push(...versionErrors.map(error => `versions[${index}]: ${error}`));
    else valid.push(version as LayoutVersion);
  });
  const seenVersions = new Set<number>();
  for (const version of valid) {
    if (seenVersions.has(version.layoutVersion)) errors.push(`Duplicate layoutVersion ${version.layoutVersion}.`);
    seenVersions.add(version.layoutVersion);
  }
  const byVersion = [...valid].sort((a, b) => a.layoutVersion - b.layoutVersion);
  for (let index = 1; index < byVersion.length; index += 1) {
    const previous = byVersion[index - 1];
    const current = byVersion[index];
    if (Date.parse(current.effectiveFrom) <= Date.parse(previous.effectiveFrom)) {
      errors.push(
        `Layout ${current.layoutVersion} effectiveFrom must be after layout ${previous.layoutVersion} effectiveFrom.`,
      );
    }
  }
  return errors;
}

/** Copy sorted by effective date (then version), the order resolution uses. */
export function sortLayoutVersions(versions: readonly LayoutVersion[]): LayoutVersion[] {
  return [...versions].sort((a, b) =>
    Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom) || a.layoutVersion - b.layoutVersion);
}

/** The layout version in effect at an instant, or null before the first version. */
export function layoutEffectiveAt(
  versions: readonly LayoutVersion[],
  instant: string | Date,
): LayoutVersion | null {
  const at = instant instanceof Date ? instant.getTime() : Date.parse(instant);
  if (Number.isNaN(at)) return null;
  let effective: LayoutVersion | null = null;
  for (const version of sortLayoutVersions(versions)) {
    if (Date.parse(version.effectiveFrom) > at) break;
    effective = version;
  }
  return effective;
}

/**
 * Resolve one recorder row at one instant to its permanent door and
 * housing through the version effective at that instant. Returns null
 * when no version is in effect yet, the row is unmapped in that version,
 * or the row/instant is invalid. Renumbering therefore never moves
 * history: old instants resolve through old versions.
 */
export function resolveRowDoor(
  versions: readonly LayoutVersion[],
  instant: string | Date,
  row: number,
): ResolvedDoor | null {
  if (!Number.isInteger(row) || row < 1 || row > LAYOUT_ROW_COUNT) return null;
  const layout = layoutEffectiveAt(versions, instant);
  if (!layout) return null;
  const mapping = layout.rowToDoor.find(entry => entry.row === row);
  if (!mapping) return null;
  const door = layout.doors.find(entry => entry.doorId === mapping.doorId);
  if (!door) return null;
  const housing = layout.housings.find(entry => entry.housingId === door.housingId);
  if (!housing) return null;
  return {
    row,
    doorId: door.doorId,
    housingId: housing.housingId,
    doorLabel: door.label,
    housingLabel: housing.label,
    unitTypeId: door.unitTypeId ?? null,
    layoutVersion: layout.layoutVersion,
  };
}

/**
 * Join layout resolution onto session rows for presentation, graphs and
 * export. The input rows are not mutated; unresolved rows carry null
 * annotation fields. Session row identity stays `number`; door identity
 * comes only from the version effective at `hourSlot`.
 */
export function annotateSessionRows<T extends { number: number }>(
  rows: readonly T[],
  hourSlot: string,
  versions: readonly LayoutVersion[],
): Array<T & LayoutAnnotation> {
  return rows.map(row => {
    const resolved = resolveRowDoor(versions, hourSlot, row.number);
    return {
      ...row,
      doorId: resolved?.doorId ?? null,
      housingId: resolved?.housingId ?? null,
      doorLabel: resolved?.doorLabel ?? null,
      housingLabel: resolved?.housingLabel ?? null,
      unitTypeId: resolved?.unitTypeId ?? null,
      layoutVersion: resolved?.layoutVersion ?? null,
    };
  });
}

export type HousingGroup<T> = {
  housingId: string | null;
  housingLabel: string | null;
  items: T[];
};

/**
 * Group annotated items (rows, readings or series points carrying
 * `housingId`/`housingLabel`) by housing for graphs. Groups are ordered
 * by housing label then ID; unresolved items (null housing) group last
 * under a null housing so history before the first layout stays visible
 * instead of silently dropping.
 */
export function groupByHousing<T extends { housingId: string | null; housingLabel?: string | null }>(
  items: readonly T[],
): Array<HousingGroup<T>> {
  const groups = new Map<string, HousingGroup<T>>();
  for (const item of items) {
    const key = item.housingId ?? '';
    const group = groups.get(key) ?? {
      housingId: item.housingId,
      housingLabel: item.housingId ? (item.housingLabel ?? null) : null,
      items: [],
    };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.housingId === null) return 1;
    if (b.housingId === null) return -1;
    const byLabel = (a.housingLabel ?? '').localeCompare(b.housingLabel ?? '');
    return byLabel !== 0 ? byLabel : (a.housingId ?? '').localeCompare(b.housingId ?? '');
  });
}
