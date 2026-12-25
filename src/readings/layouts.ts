// Versioned layouts as sections (name + row range + unit type), issue
// #168. This reimplements the #28 door/housing layouts and the #29
// singleton unit-types config as one encrypted document per version;
// there are no layouts in production, so old-shape payloads simply fail
// validation — there is intentionally no migration or compatibility code.
//
// A layout section covers a contiguous range of recorder rows (1-50)
// and names their unit type. Versions carry `effectiveFrom` instants:
// the version in effect at a session's hour slot decides which section
// (and therefore which limits) a row meant at that time, so later
// re-ranging never rewrites what earlier readings meant. Rows keep
// their recorder row number as identity in every version; rows outside
// every section are unnamed/untyped (gaps are allowed).
//
// Frozen contract for consumers:
// - `LayoutVersion.version` is 2; `unitTypes` are defined in the same
//   document their sections reference, so limits always resolve from
//   the version effective at the reading's hour.
// - `resolveRowSection(versions, instant, row)` returns
//   `{ row, layoutVersion, sectionName, unitTypeId }` for the version
//   effective at `instant` (`sectionName`/`unitTypeId` null for gap
//   rows), or null before the first version / for invalid inputs.
// - `annotateSessionRows` adds `sectionName`, `unitTypeId` and
//   `layoutVersion` (all null when no version is in effect) to rows.
// - `groupBySection` groups annotated items by `sectionName` for
//   graphs, with the unnamed (null) group last.
//
// Layout plaintext is encrypted before it leaves the manager browser
// (see layout-store.ts) and is never sent to recorders: the server
// store is manager-only and holds opaque fixed-size envelopes.

export const LAYOUT_ROW_COUNT = 50;

/** Acceptable range for one reading field. A null bound means unbounded. */
export type LimitRange = { min: number | null; max: number | null };

/** A named unit type with acceptable temp/product ranges (retained #29 rules). */
export type UnitType = {
  id: string;
  name: string;
  limits: { temp: LimitRange; product: LimitRange };
};

/** One layout section: a name, a recorder row range, and a unit type. */
export type LayoutSection = {
  name: string;
  fromRow: number;
  toRow: number;
  unitTypeId: string;
};

export type LayoutVersion = {
  version: 2;
  layoutVersion: number;
  effectiveFrom: string;
  unitTypes: UnitType[];
  sections: LayoutSection[];
};

export type ResolvedSection = {
  row: number;
  layoutVersion: number;
  sectionName: string | null;
  unitTypeId: string | null;
};

export type LayoutAnnotation = {
  sectionName: string | null;
  unitTypeId: string | null;
  layoutVersion: number | null;
};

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

function limitRangeErrors(value: unknown, label: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`Unit type ${label} limits are required.`);
    return;
  }
  const bounds: Array<[string, unknown]> = [['minimum', value.min], ['maximum', value.max]];
  const parsed: Array<number | null> = [];
  for (const [bound, raw] of bounds) {
    if (raw === null || raw === undefined) { parsed.push(null); continue; }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      errors.push(`Unit type limit ${label} ${bound} must be a number or null (unbounded).`);
      parsed.push(null);
      continue;
    }
    parsed.push(raw);
  }
  const [min, max] = parsed;
  if (min !== null && max !== null && min > max) {
    errors.push(`Unit type ${label} minimum limit must not exceed its maximum limit.`);
  }
}

/**
 * Totally-ordered validation of one layout version. Returns every
 * problem found (empty when valid) so the combined admin form can show
 * them all at once: unit-type rules from #29 (non-empty unique names
 * and IDs, parseable limits, min ≤ max per field, blank = unbounded)
 * plus section rules (non-empty name, `1 ≤ fromRow ≤ toRow ≤ 50`,
 * `unitTypeId` defined in the same save, ranges must not overlap).
 */
export function layoutVersionErrors(candidate: unknown): string[] {
  if (!isRecord(candidate)) return ['Layout must be an object.'];
  const errors: string[] = [];
  if (candidate.version !== 2) errors.push('Layout version must be 2.');
  if (typeof candidate.layoutVersion !== 'number' || !Number.isInteger(candidate.layoutVersion) || candidate.layoutVersion < 1) {
    errors.push('layoutVersion must be a positive integer.');
  }
  if (Number.isNaN(parseInstant(candidate.effectiveFrom))) {
    errors.push('effectiveFrom must be a valid date string.');
  }

  const typeIds = new Set<string>();
  if (!Array.isArray(candidate.unitTypes)) {
    errors.push('unitTypes must be an array.');
  } else {
    const typeNames = new Set<string>();
    candidate.unitTypes.forEach((type, index) => {
      if (!isRecord(type)) { errors.push(`unitTypes[${index}] must be an object.`); return; }
      if (!validId(type.id)) errors.push(`unitTypes[${index}].id must be a non-empty string.`);
      else if (typeIds.has(type.id)) errors.push(`Duplicate unit type id "${type.id}".`);
      else typeIds.add(type.id);
      if (!validLabel(type.name)) {
        errors.push(`unitTypes[${index}].name must be a non-empty string.`);
      } else if (typeNames.has(type.name.trim().toLowerCase())) {
        errors.push(`Duplicate unit type name "${type.name}".`);
      } else typeNames.add(type.name.trim().toLowerCase());
      const label = validLabel(type.name) ? `"${type.name}"` : `${index + 1}`;
      if (!isRecord(type.limits)) {
        errors.push(`Unit type ${label} needs temp and product limits.`);
        return;
      }
      limitRangeErrors(type.limits.temp, `${label} temp`, errors);
      limitRangeErrors(type.limits.product, `${label} product`, errors);
    });
  }

  if (!Array.isArray(candidate.sections)) {
    errors.push('sections must be an array.');
  } else {
    const ranges: Array<{ index: number; name: string; fromRow: number; toRow: number }> = [];
    candidate.sections.forEach((section, index) => {
      if (!isRecord(section)) { errors.push(`sections[${index}] must be an object.`); return; }
      if (!validLabel(section.name)) errors.push(`sections[${index}].name must be a non-empty string.`);
      const fromRaw = section.fromRow;
      const toRaw = section.toRow;
      const fromOk = typeof fromRaw === 'number' && Number.isInteger(fromRaw) && fromRaw >= 1 && fromRaw <= LAYOUT_ROW_COUNT;
      const toOk = typeof toRaw === 'number' && Number.isInteger(toRaw) && toRaw >= 1 && toRaw <= LAYOUT_ROW_COUNT;
      if (!fromOk) errors.push(`sections[${index}].fromRow must be an integer between 1 and ${LAYOUT_ROW_COUNT}.`);
      if (!toOk) errors.push(`sections[${index}].toRow must be an integer between 1 and ${LAYOUT_ROW_COUNT}.`);
      if (fromOk && toOk) {
        if (fromRaw > toRaw) {
          errors.push(`sections[${index}].fromRow must not exceed its toRow.`);
        } else {
          ranges.push({
            index,
            name: validLabel(section.name) ? section.name : `section ${index + 1}`,
            fromRow: fromRaw,
            toRow: toRaw,
          });
        }
      }
      if (!validId(section.unitTypeId) || !typeIds.has(section.unitTypeId)) {
        errors.push(`sections[${index}].unitTypeId must name a unit type defined in this layout.`);
      }
    });
    const ordered = [...ranges].sort((a, b) => a.fromRow - b.fromRow || a.toRow - b.toRow);
    for (let i = 1; i < ordered.length; i += 1) {
      const previous = ordered[i - 1];
      const current = ordered[i];
      if (current.fromRow <= previous.toRow) {
        errors.push(
          `Section ranges overlap: rows ${previous.fromRow}-${previous.toRow} ("${previous.name}") and rows ${current.fromRow}-${current.toRow} ("${current.name}") overlap.`,
        );
      }
    }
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
 * effect.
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

/** Next plaintext layout version number after the latest loaded version (1 for the first). */
export function nextLayoutVersionNumber(versions: readonly LayoutVersion[]): number {
  return versions.reduce((max, version) => Math.max(max, version.layoutVersion), 0) + 1;
}

/**
 * Save-time `effectiveFrom` for a new version: now, guarded so rapid
 * successive saves stay strictly after the latest existing version and
 * can never collide on the same instant.
 */
export function guardedSaveInstant(
  versions: readonly LayoutVersion[],
  now: Date = new Date(),
): string {
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const version of versions) {
    const ms = Date.parse(version.effectiveFrom);
    if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
  }
  const candidate = now.getTime();
  const effectiveMs = candidate > latestMs ? candidate : latestMs + 1;
  return new Date(effectiveMs).toISOString();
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

/** The section covering `row` in one layout version, or undefined for gap rows/invalid rows. */
export function sectionForRow(layout: LayoutVersion, row: number): LayoutSection | undefined {
  if (!Number.isInteger(row) || row < 1 || row > LAYOUT_ROW_COUNT) return undefined;
  return layout.sections.find(section => row >= section.fromRow && row <= section.toRow);
}

/**
 * Resolve one recorder row at one instant to its section through the
 * version effective at that instant. Returns null when no version is
 * in effect yet or the row/instant is invalid; gap rows resolve to
 * null section fields under the effective layout version. Re-ranging
 * therefore never moves history: old instants resolve through old
 * versions.
 */
export function resolveRowSection(
  versions: readonly LayoutVersion[],
  instant: string | Date,
  row: number,
): ResolvedSection | null {
  if (!Number.isInteger(row) || row < 1 || row > LAYOUT_ROW_COUNT) return null;
  const layout = layoutEffectiveAt(versions, instant);
  if (!layout) return null;
  const section = sectionForRow(layout, row);
  return {
    row,
    layoutVersion: layout.layoutVersion,
    sectionName: section?.name ?? null,
    unitTypeId: section?.unitTypeId ?? null,
  };
}

/**
 * Join layout resolution onto session rows for presentation, graphs
 * and export. The input rows are not mutated; rows with no version in
 * effect carry null annotation fields. Session row identity stays
 * `number`; section identity comes only from the version effective at
 * `hourSlot`.
 */
export function annotateSessionRows<T extends { number: number }>(
  rows: readonly T[],
  hourSlot: string,
  versions: readonly LayoutVersion[],
): Array<T & LayoutAnnotation> {
  return rows.map(row => {
    const resolved = resolveRowSection(versions, hourSlot, row.number);
    return {
      ...row,
      sectionName: resolved?.sectionName ?? null,
      unitTypeId: resolved?.unitTypeId ?? null,
      layoutVersion: resolved?.layoutVersion ?? null,
    };
  });
}

export type SectionGroup<T> = {
  sectionName: string | null;
  items: T[];
};

/**
 * Group annotated items (rows, readings or series points carrying
 * `sectionName`) by section for graphs. Groups keep first-encounter
 * order; unresolved/gap items (null section) group last under a null
 * section so history before the first layout (or rows outside every
 * section) stays visible instead of silently dropping.
 */
export function groupBySection<T extends { sectionName: string | null }>(
  items: readonly T[],
): Array<SectionGroup<T>> {
  const groups = new Map<string, SectionGroup<T>>();
  for (const item of items) {
    const key = item.sectionName ?? '';
    const group = groups.get(key) ?? {
      sectionName: item.sectionName,
      items: [],
    };
    group.items.push(item);
    groups.set(key, group);
  }
  const ordered = [...groups.values()];
  const nullIndex = ordered.findIndex(group => group.sectionName === null);
  if (nullIndex !== -1 && nullIndex < ordered.length - 1) {
    const [nullGroup] = ordered.splice(nullIndex, 1);
    ordered.push(nullGroup);
  }
  return ordered;
}
