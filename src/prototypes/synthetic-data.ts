// Synthetic graph-prototype dataset (issue #147, direction selection only).
//
// FAKE DATA ONLY: this module generates a deterministic, seeded stand-in
// for 90 days of hourly unit/product readings so the owner can compare
// candidate graph directions under /prototypes. It imports nothing from
// the production readings code, never touches decrypted sessions, and is
// not linked from production navigation. Production HistoryGraph, the
// AdminReadings day graph, and the exact/hourly series logic in
// history-graph.ts are deliberately unchanged; the point kinds and
// void/empty/missing semantics here mirror that logic (voided points keep
// their value but never count or flag as excursions; empty stays distinct
// from missing) so the prototype comparison stays honest.
//
// Patterns modelled: product runs hotter than unit for the same door/hour,
// a daily cycle plus slow drift, a handful of multi-hour excursions above
// per-unit-type placeholder safe-limit thresholds, scattered missed hours
// plus two fleet-wide outage windows, explicit empty cells, and voided
// points. One seed always produces the identical dataset.

export const PROTOTYPE_HOUR_MS = 60 * 60 * 1000;
export const PROTOTYPE_DAY_MS = 24 * PROTOTYPE_HOUR_MS;
export const PROTOTYPE_DAYS = 90;
export const PROTOTYPE_TOTAL_SLOTS = PROTOTYPE_DAYS * 24;
export const PROTOTYPE_DOOR_COUNT = 50;
/** Fixed seed: the same prototype dataset on every load. */
export const PROTOTYPE_SEED = 1472026;
/** Fixed window end (exclusive) so tests never depend on the run date. */
export const PROTOTYPE_END_MS = Date.UTC(2026, 11, 10, 0, 0, 0);
export const PROTOTYPE_START_MS = PROTOTYPE_END_MS - PROTOTYPE_TOTAL_SLOTS * PROTOTYPE_HOUR_MS;

export const PROTOTYPE_PRESET_DAYS = [1, 7, 14, 30, 90] as const;
export type PrototypePresetDays = (typeof PROTOTYPE_PRESET_DAYS)[number];

export type PrototypeField = 'temp' | 'product';
export type PrototypePointKind = 'value' | 'voided' | 'empty' | 'missing';

export type PrototypePoint = {
  tMs: number;
  hourSlotMs: number;
  /** Temperature for value/voided points; null for empty/missing. */
  value: number | null;
  kind: PrototypePointKind;
};

export type PrototypeHousing = { housingId: string; label: string };

export type PrototypeUnitType = {
  id: string;
  label: string;
  /** Placeholder safe-limit maxima (the eventual per-door/unit-type line). */
  thresholds: { temp: number; product: number };
};

export type PrototypeDoor = {
  rowNumber: number;
  doorId: string;
  label: string;
  housingId: string;
  housingLabel: string;
  unitTypeId: string;
  thresholdTemp: number;
  thresholdProduct: number;
};

export type PrototypeDoorSeries = {
  door: PrototypeDoor;
  temp: PrototypePoint[];
  product: PrototypePoint[];
};

/** One door's hourly series restricted to a preset range. */
export type PrototypeDoorSlice = PrototypeDoorSeries;

export type PrototypeDataset = {
  seed: number;
  startMs: number;
  endMs: number;
  totalSlots: number;
  housings: PrototypeHousing[];
  unitTypes: PrototypeUnitType[];
  doors: PrototypeDoorSeries[];
};

export type PrototypeRangeSlice = {
  days: PrototypePresetDays;
  fromMs: number;
  toMs: number;
  doors: PrototypeDoorSlice[];
};

/** Deterministic PRNG (mulberry32): same seed, same stream, everywhere. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOUSINGS: PrototypeHousing[] = [
  { housingId: 'fake-housing-north-row', label: 'North Row' },
  { housingId: 'fake-housing-south-row', label: 'South Row' },
  { housingId: 'fake-housing-dockside', label: 'Dockside' },
  { housingId: 'fake-housing-freezer-a', label: 'Freezer A' },
  { housingId: 'fake-housing-freezer-b', label: 'Freezer B' },
];

const UNIT_TYPES: PrototypeUnitType[] = [
  { id: 'fake-freezer', label: 'Freezer', thresholds: { temp: -14, product: -11 } },
  { id: 'fake-chiller', label: 'Chiller', thresholds: { temp: 7, product: 9 } },
];

/** Housing for a 1-based door row: 12 / 12 / 10 / 9 / 7 = 50 doors. */
function housingForRow(rowNumber: number): PrototypeHousing {
  if (rowNumber <= 12) return HOUSINGS[0];
  if (rowNumber <= 24) return HOUSINGS[1];
  if (rowNumber <= 34) return HOUSINGS[2];
  if (rowNumber <= 43) return HOUSINGS[3];
  return HOUSINGS[4];
}

function unitTypeForRow(rowNumber: number): PrototypeUnitType {
  const housing = housingForRow(rowNumber);
  if (housing.housingId === 'fake-housing-freezer-a' || housing.housingId === 'fake-housing-freezer-b') {
    return UNIT_TYPES[0];
  }
  if (housing.housingId === 'fake-housing-dockside') {
    // Deterministic mix so one housing can hold both kinds of door.
    return rowNumber % 2 === 0 ? UNIT_TYPES[0] : UNIT_TYPES[1];
  }
  return UNIT_TYPES[1];
}

/** Fleet-wide outage windows (slot indexes): every door is missing there. */
const OUTAGE_WINDOWS: Array<[number, number]> = [[400, 406], [1500, 1506]];

function inOutage(slotIndex: number): boolean {
  return OUTAGE_WINDOWS.some(([from, to]) => slotIndex >= from && slotIndex < to);
}

type ExcursionEpisode = { rowNumber: number; startSlot: number; durationSlots: number; magnitude: number };

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pickPointKind(draw: number): PrototypePointKind {
  // ~2.5% missed, ~1.5% explicit empty, ~1% voided, the rest counted values.
  if (draw < 0.025) return 'missing';
  if (draw < 0.04) return 'empty';
  if (draw < 0.05) return 'voided';
  return 'value';
}

function episodeBoost(episodes: readonly ExcursionEpisode[], rowNumber: number, slotIndex: number): number {
  let boost = 0;
  for (const episode of episodes) {
    if (episode.rowNumber !== rowNumber) continue;
    const offset = slotIndex - episode.startSlot;
    if (offset < 0 || offset >= episode.durationSlots) continue;
    // Smooth hump: ramps up, peaks mid-episode, settles back down.
    const phase = (offset + 0.5) / episode.durationSlots;
    boost += episode.magnitude * Math.sin(phase * Math.PI);
  }
  return boost;
}

/**
 * Generate the full 90-day hourly dataset for a seed. Pure and
 * deterministic: the rng is consumed in a fixed door/slot order, so two
 * calls with the same seed produce identical points. Throws RangeError
 * for a non-integer seed.
 */
export function generateSyntheticDataset(seed: number = PROTOTYPE_SEED): PrototypeDataset {
  if (!Number.isInteger(seed)) throw new RangeError(`Synthetic seed must be an integer, got ${seed}`);
  const rng = mulberry32(seed);

  // Per-door character, drawn first in row order.
  type DoorCharacter = { baseTemp: number; offset: number; amplitude: number; phase: number; slowPhase: number; productDelta: number };
  const characters: DoorCharacter[] = [];
  const doors: PrototypeDoor[] = [];
  for (let rowNumber = 1; rowNumber <= PROTOTYPE_DOOR_COUNT; rowNumber += 1) {
    const housing = housingForRow(rowNumber);
    const unitType = unitTypeForRow(rowNumber);
    const baseTemp = unitType.id === 'fake-freezer' ? -19 : 3;
    characters.push({
      baseTemp,
      offset: (rng() - 0.5) * 1.6,
      amplitude: 0.7 + rng() * 0.7,
      phase: rng() * Math.PI * 2,
      slowPhase: rng() * Math.PI * 2,
      productDelta: 1.8 + rng() * 1.6,
    });
    doors.push({
      rowNumber,
      doorId: `fake-door-${rowNumber}`,
      label: `Door ${rowNumber}`,
      housingId: housing.housingId,
      housingLabel: housing.label,
      unitTypeId: unitType.id,
      thresholdTemp: unitType.thresholds.temp,
      thresholdProduct: unitType.thresholds.product,
    });
  }

  // Seven excursion episodes on distinct doors, kept clear of the outages
  // so every episode is actually visible in the prototypes.
  const episodeDoors = new Set<number>();
  const episodes: ExcursionEpisode[] = [];
  while (episodes.length < 7) {
    const rowNumber = 1 + Math.floor(rng() * PROTOTYPE_DOOR_COUNT);
    if (episodeDoors.has(rowNumber)) continue;
    let startSlot = 24 + Math.floor(rng() * (PROTOTYPE_TOTAL_SLOTS - 48));
    if (inOutage(startSlot) || inOutage(startSlot + 10)) startSlot += 24;
    episodeDoors.add(rowNumber);
    episodes.push({
      rowNumber,
      startSlot,
      durationSlots: 5 + Math.floor(rng() * 5),
      magnitude: 6.5 + rng() * 2,
    });
  }

  const doorSeries: PrototypeDoorSeries[] = doors.map((door, doorIndex) => {
    const character = characters[doorIndex];
    const temp: PrototypePoint[] = [];
    const product: PrototypePoint[] = [];
    for (let slot = 0; slot < PROTOTYPE_TOTAL_SLOTS; slot += 1) {
      const tMs = PROTOTYPE_START_MS + slot * PROTOTYPE_HOUR_MS;
      const hourOfDay = ((tMs / PROTOTYPE_HOUR_MS) % 24 + 24) % 24;
      const daily = Math.sin((hourOfDay / 24) * Math.PI * 2 + character.phase) * character.amplitude;
      const slow = Math.sin((slot / (24 * 9)) * Math.PI * 2 + character.slowPhase) * 0.5;
      const boost = episodeBoost(episodes, door.rowNumber, slot);
      const unitNoise = (rng() + rng() + rng() - 1.5) * 0.9;
      const productJitter = (rng() - 0.5) * 0.3;
      const unitValue = round1(character.baseTemp + character.offset + daily + slow + unitNoise + boost);
      // Product is derived from the unit value so counted pairs always
      // keep product hotter than unit, excursions included.
      const productValue = round1(unitValue + character.productDelta + productJitter + boost * 0.35);
      const tempKind = inOutage(slot) ? 'missing' : pickPointKind(rng());
      const productKind = inOutage(slot) ? 'missing' : pickPointKind(rng());
      temp.push({
        tMs,
        hourSlotMs: tMs,
        value: tempKind === 'empty' || tempKind === 'missing' ? null : unitValue,
        kind: tempKind,
      });
      product.push({
        tMs,
        hourSlotMs: tMs,
        value: productKind === 'empty' || productKind === 'missing' ? null : productValue,
        kind: productKind,
      });
    }
    return { door, temp, product };
  });

  return {
    seed,
    startMs: PROTOTYPE_START_MS,
    endMs: PROTOTYPE_END_MS,
    totalSlots: PROTOTYPE_TOTAL_SLOTS,
    housings: HOUSINGS.map(housing => ({ ...housing })),
    unitTypes: UNIT_TYPES.map(unitType => ({ ...unitType, thresholds: { ...unitType.thresholds } })),
    doors: doorSeries,
  };
}

const datasetCache = new Map<number, PrototypeDataset>();

/** Cached dataset for the prototype page (one generation per seed). */
export function getSyntheticDataset(seed: number = PROTOTYPE_SEED): PrototypeDataset {
  let dataset = datasetCache.get(seed);
  if (!dataset) {
    dataset = generateSyntheticDataset(seed);
    datasetCache.set(seed, dataset);
  }
  return dataset;
}

/** True when the value is one of the supported range presets. */
export function isPrototypePresetDays(days: number): days is PrototypePresetDays {
  return (PROTOTYPE_PRESET_DAYS as readonly number[]).includes(days);
}

/**
 * The trailing preset window of the dataset (the last `days` days ending
 * at the dataset end). Throws RangeError for any non-preset day count so
 * the UI can only ever request a supported comparison range.
 */
export function sliceDataset(dataset: PrototypeDataset, days: number): PrototypeRangeSlice {
  if (!isPrototypePresetDays(days)) {
    throw new RangeError(`Prototype range must be one of ${PROTOTYPE_PRESET_DAYS.join(', ')} days, got ${days}`);
  }
  const slotCount = days * 24;
  const fromIndex = dataset.totalSlots - slotCount;
  return {
    days,
    fromMs: dataset.startMs + fromIndex * PROTOTYPE_HOUR_MS,
    toMs: dataset.endMs,
    doors: dataset.doors.map(doorSeries => ({
      door: doorSeries.door,
      temp: doorSeries.temp.slice(fromIndex),
      product: doorSeries.product.slice(fromIndex),
    })),
  };
}

/** True only for counted numeric readings (recorded, not voided). */
export function isCountedValue(point: PrototypePoint): boolean {
  return point.kind === 'value' && point.value !== null;
}

/**
 * True when a counted value sits strictly above the placeholder safe
 * limit. Voided points keep their value for display but never count as
 * excursions, mirroring the production highlighting rule.
 */
export function isExcursion(point: PrototypePoint, threshold: number): boolean {
  return isCountedValue(point) && (point.value as number) > threshold;
}

export type PrototypeSeriesSummary = {
  counted: number;
  voided: number;
  empty: number;
  missing: number;
  excursions: number;
  /** Min/max/mean over counted values only; null when nothing counted. */
  min: number | null;
  max: number | null;
  mean: number | null;
};

export function summarizeSeries(points: readonly PrototypePoint[], threshold: number): PrototypeSeriesSummary {
  let counted = 0;
  let voided = 0;
  let empty = 0;
  let missing = 0;
  let excursions = 0;
  let total = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    if (point.kind === 'voided') voided += 1;
    else if (point.kind === 'empty') empty += 1;
    else if (point.kind === 'missing') missing += 1;
    else if (point.value !== null) {
      counted += 1;
      total += point.value;
      if (point.value < min) min = point.value;
      if (point.value > max) max = point.value;
      if (point.value > threshold) excursions += 1;
    }
  }
  return {
    counted,
    voided,
    empty,
    missing,
    excursions,
    min: counted === 0 ? null : min,
    max: counted === 0 ? null : max,
    mean: counted === 0 ? null : total / counted,
  };
}

export type PrototypeDoorSummary = { temp: PrototypeSeriesSummary; product: PrototypeSeriesSummary };

export function summarizeDoor(doorSlice: PrototypeDoorSlice): PrototypeDoorSummary {
  return {
    temp: summarizeSeries(doorSlice.temp, doorSlice.door.thresholdTemp),
    product: summarizeSeries(doorSlice.product, doorSlice.door.thresholdProduct),
  };
}

export type PrototypeDoorRank = {
  doorSlice: PrototypeDoorSlice;
  /** Counted points strictly above their field threshold, both fields combined. */
  excursions: number;
  /** Highest counted value minus its threshold across both fields (negative = never crossed); null when nothing counted. */
  worstMargin: number | null;
  crossed: boolean;
};

/**
 * Rank doors by attention needed: any door that actually crossed its
 * threshold outranks every door that never crossed, however close the
 * latter ran (the crossing multiplier tier). Within the crossed tier,
 * more excursions first, then the worst (largest) margin; within the
 * clean tier, closest approach to a threshold first.
 */
export function rankDoors(doors: readonly PrototypeDoorSlice[]): PrototypeDoorRank[] {
  const ranks = doors.map(doorSlice => {
    let excursions = 0;
    let worstMargin: number | null = null;
    const fields = [
      { points: doorSlice.temp, threshold: doorSlice.door.thresholdTemp },
      { points: doorSlice.product, threshold: doorSlice.door.thresholdProduct },
    ];
    for (const { points, threshold } of fields) {
      for (const point of points) {
        if (!isCountedValue(point)) continue;
        const margin = (point.value as number) - threshold;
        if (worstMargin === null || margin > worstMargin) worstMargin = margin;
        if (margin > 0) excursions += 1;
      }
    }
    return { doorSlice, excursions, worstMargin, crossed: excursions > 0 };
  });
  return ranks.sort((a, b) => {
    if (a.crossed !== b.crossed) return a.crossed ? -1 : 1;
    if (a.crossed && a.excursions !== b.excursions) return b.excursions - a.excursions;
    const aMargin = a.worstMargin ?? -Infinity;
    const bMargin = b.worstMargin ?? -Infinity;
    if (aMargin !== bMargin) return bMargin - aMargin;
    return a.doorSlice.door.rowNumber - b.doorSlice.door.rowNumber;
  });
}

/** Split counted points into drawable runs, breaking at gaps/empties/voided. */
export function splitCountedRuns(points: readonly PrototypePoint[]): PrototypePoint[][] {
  const runs: PrototypePoint[][] = [];
  let current: PrototypePoint[] = [];
  for (const point of points) {
    if (isCountedValue(point)) {
      current.push(point);
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/**
 * Value bounds over numeric points (counted and voided, so faded voided
 * markers stay on scale — same choice as the production history graph).
 * Returns null when no numeric point exists.
 */
export function seriesBounds(...seriesList: readonly (readonly PrototypePoint[])[]): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const points of seriesList) {
    for (const point of points) {
      if (point.value === null) continue;
      if (point.value < min) min = point.value;
      if (point.value > max) max = point.value;
    }
  }
  return min === Infinity ? null : { min, max };
}

export type PrototypeBucket = {
  fromMs: number;
  toMs: number;
  kind: 'excursion' | 'value' | 'voided' | 'empty' | 'missing';
  /** Mean of counted values in the bucket; null when nothing counted. */
  value: number | null;
  counted: number;
  excursions: number;
};

/**
 * Aggregate hourly points into consecutive buckets of `bucketHours`
 * slots (index chunking; inputs are contiguous hourly slices). Kind
 * precedence: any excursion wins, then any counted value, then voided,
 * then empty, otherwise missing — so brief excursions stay visible at
 * coarse ranges without inventing data where nothing counted.
 */
export function bucketSeries(
  points: readonly PrototypePoint[],
  threshold: number,
  bucketHours: number,
): PrototypeBucket[] {
  if (!Number.isInteger(bucketHours) || bucketHours < 1) {
    throw new RangeError(`Bucket size must be a positive integer number of hours, got ${bucketHours}`);
  }
  const buckets: PrototypeBucket[] = [];
  for (let start = 0; start < points.length; start += bucketHours) {
    const chunk = points.slice(start, start + bucketHours);
    let counted = 0;
    let excursions = 0;
    let total = 0;
    let hasVoided = false;
    let hasEmpty = false;
    for (const point of chunk) {
      if (point.kind === 'voided') hasVoided = true;
      else if (point.kind === 'empty') hasEmpty = true;
      else if (isCountedValue(point)) {
        counted += 1;
        total += point.value as number;
        if ((point.value as number) > threshold) excursions += 1;
      }
    }
    const kind: PrototypeBucket['kind'] = excursions > 0
      ? 'excursion'
      : counted > 0 ? 'value' : hasVoided ? 'voided' : hasEmpty ? 'empty' : 'missing';
    buckets.push({
      fromMs: chunk[0].tMs,
      toMs: chunk[chunk.length - 1].tMs + PROTOTYPE_HOUR_MS,
      kind,
      value: counted === 0 ? null : total / counted,
      counted,
      excursions,
    });
  }
  return buckets;
}

/** Heatmap column width per preset, keeping cell counts renderable. */
export function heatmapBucketHours(days: PrototypePresetDays): number {
  switch (days) {
    case 1: return 1;
    case 7: return 1;
    case 14: return 3;
    case 30: return 6;
    case 90: return 12;
  }
}

/** Overview time-bucket width per preset (fleet band at a glance). */
export function overviewBucketHours(days: PrototypePresetDays): number {
  switch (days) {
    case 1: return 1;
    case 7: return 2;
    case 14: return 6;
    case 30: return 12;
    case 90: return 24;
  }
}

export type PrototypeOverviewBucket = {
  fromMs: number;
  toMs: number;
  /** Counted-value spread across all doors in the bucket; null when empty. */
  min: number | null;
  max: number | null;
  mean: number | null;
  counted: number;
  excursions: number;
};

/**
 * Fleet overview aggregates: per time bucket, the min/max/mean of counted
 * values across every door for one field, plus how many counted values
 * exceeded their own door threshold. All door slices must share the same
 * slot count (true for sliceDataset output).
 */
export function overviewBuckets(
  doorSlices: readonly PrototypeDoorSlice[],
  field: PrototypeField,
  bucketHours: number,
): PrototypeOverviewBucket[] {
  if (!Number.isInteger(bucketHours) || bucketHours < 1) {
    throw new RangeError(`Bucket size must be a positive integer number of hours, got ${bucketHours}`);
  }
  if (doorSlices.length === 0) return [];
  const slotCount = doorSlices[0][field].length;
  for (const doorSlice of doorSlices) {
    if (doorSlice[field].length !== slotCount) {
      throw new RangeError('Overview slices must all share the same slot count.');
    }
  }
  const buckets: PrototypeOverviewBucket[] = [];
  for (let start = 0; start < slotCount; start += bucketHours) {
    const end = Math.min(start + bucketHours, slotCount);
    let counted = 0;
    let excursions = 0;
    let total = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const doorSlice of doorSlices) {
      const threshold = field === 'temp' ? doorSlice.door.thresholdTemp : doorSlice.door.thresholdProduct;
      const points = doorSlice[field];
      for (let index = start; index < end; index += 1) {
        const point = points[index];
        if (!isCountedValue(point)) continue;
        const value = point.value as number;
        counted += 1;
        total += value;
        if (value < min) min = value;
        if (value > max) max = value;
        if (value > threshold) excursions += 1;
      }
    }
    buckets.push({
      fromMs: doorSlices[0][field][start].tMs,
      toMs: doorSlices[0][field][end - 1].tMs + PROTOTYPE_HOUR_MS,
      min: counted === 0 ? null : min,
      max: counted === 0 ? null : max,
      mean: counted === 0 ? null : total / counted,
      counted,
      excursions,
    });
  }
  return buckets;
}

/**
 * Even-stride sampling for dense charts: keeps at most `maxPoints`
 * points (always including the first and last), preserving point kinds
 * so sampled gaps still break lines. Rendering aid only — summaries
 * always use the full hourly series.
 */
export function downsamplePoints(points: readonly PrototypePoint[], maxPoints: number): PrototypePoint[] {
  if (!Number.isInteger(maxPoints) || maxPoints < 2) {
    throw new RangeError(`Downsample limit must be an integer of at least 2, got ${maxPoints}`);
  }
  if (points.length <= maxPoints) return [...points];
  const stride = Math.ceil(points.length / maxPoints);
  const sampled: PrototypePoint[] = [];
  for (let index = 0; index < points.length; index += stride) sampled.push(points[index]);
  if (sampled[sampled.length - 1] !== points[points.length - 1]) sampled.push(points[points.length - 1]);
  return sampled;
}

/** Cold-to-hot heat colour for a value within [min, max] (blue → amber → red). */
export function temperatureColor(value: number, min: number, max: number): string {
  const span = max - min;
  const t = span > 0 ? Math.min(1, Math.max(0, (value - min) / span)) : 0.5;
  const cold = [37, 99, 235];
  const mid = [245, 158, 11];
  const hot = [220, 38, 38];
  const [a, b, f] = t < 0.5 ? [cold, mid, t * 2] : [mid, hot, (t - 0.5) * 2];
  const channels = a.map((channel, index) => Math.round(channel + (b[index] - channel) * f));
  return `rgb(${channels[0]}, ${channels[1]}, ${channels[2]})`;
}

export type PrototypeVariantId = 'heatmap' | 'small-multiples' | 'overview-detail' | 'multi-row-line' | 'ranked-overview';

export type PrototypeVariantNote = {
  id: PrototypeVariantId;
  title: string;
  strengths: string;
  weaknesses: string;
  implementationCost: string;
};

/**
 * Per-variant assessment for the owner decision. Costs are judged against
 * the existing exact/hourly series logic in history-graph.ts: every
 * direction can reuse buildRowSeries hourly points (decryption chunking
 * unchanged); they differ only in aggregation and rendering.
 */
export const PROTOTYPE_VARIANTS: PrototypeVariantNote[] = [
  {
    id: 'heatmap',
    title: 'Heatmap (doors × time)',
    strengths: 'Fastest fleet scan: 50 doors by time in one view, so warm doors, outage columns, and excursion cells stand out at every preset from 1d to 90d. Clicking a row drills into the paired unit/product detail.',
    weaknesses: 'Colour alone is hard to read precisely and is weak for colour-blind users; one shared colour scale mixes freezer and chiller doors, and long ranges must bucket hours into cells, hiding exact values until drill-down.',
    implementationCost: 'Medium. Reuses hourly RowSeries per door from history-graph.ts, plus a new time-bucket aggregation and colour scale. No change to decryption or exact-view logic.',
  },
  {
    id: 'small-multiples',
    title: 'Small multiples (50 mini charts)',
    strengths: 'Best for comparing each door’s shape: every door shows paired unit and product lines on a shared time axis with its own threshold line, so drift and excursions keep their context.',
    weaknesses: 'Fifty charts are heavy to render and scroll at 90d (points must be downsampled), and spotting the single worst door still takes scanning every mini chart.',
    implementationCost: 'Medium-high. Reuses hourly RowSeries per door from history-graph.ts, but needs downsampling for long ranges and 50 small SVG renders; interaction cost is the main risk, not data logic.',
  },
  {
    id: 'overview-detail',
    title: 'Overview + detail',
    strengths: 'Answers “where and when is trouble?” first: the fleet band and excursion markers surface anomalies across all 50 doors at any preset, then the detail panel keeps the familiar paired-line inspection for one door.',
    weaknesses: 'The band mixes unit types with very different temperatures, so the overview needs careful labelling; the detail panel still shows one door at a time until the owner clicks through.',
    implementationCost: 'Medium. Needs one new cross-door bucket aggregation (min/max/mean + excursion counts) over the hourly RowSeries that history-graph.ts already builds per door; the detail panel is the current line chart reused as-is.',
  },
  {
    id: 'ranked-overview',
    title: 'Ranked overview + detail (attention first)',
    strengths: 'Answers “which doors need attention first?” instead of averaging the fleet into a straight line: doors that actually crossed a threshold always outrank doors that merely ran close, then closest approach breaks ties. The top six ranked doors sit across the top as mini-chart selectors, so the current worst offenders are one click from full detail, and changing the 1–90 day preset re-ranks for long-horizon historical investigation.',
    weaknesses: 'The ranking is only as honest as the thresholds and the crossing multiplier: a door can top the list on one marginal excursion while a chronically near-limit door waits below it. Top-six curation hides the rest of the fleet unless the full ranked list is kept alongside.',
    implementationCost: 'Medium. Reuses the hourly RowSeries per door from history-graph.ts (exact/hourly views unchanged) plus one ranking aggregation over counted margins and the restyled detail rendering; no change to decryption or series logic.',
  },
  {
    id: 'multi-row-line',
    title: 'Multi-row line chart (baseline)',
    strengths: 'Smallest step from today’s HistoryGraph: togglable multi-select rows with a legend, paired unit/product lines, and the same exact/hourly behaviour owners already know.',
    weaknesses: 'Does not scale past a handful of doors: lines overlap into spaghetti, which is exactly the single-row pain this issue set out to fix. Useful only as the comparison baseline.',
    implementationCost: 'Low. Extends the existing HistoryGraph rendering to several hourly buildRowSeries results from history-graph.ts at once (exact view untouched); no new data logic, but also no fleet overview.',
  },
];

/**
 * Recommended direction for the follow-up implementation issue (owner to
 * confirm on issue #147): overview + detail, with heatmap-style excursion
 * surfacing retained inside the overview. Rationale: it is the only
 * variant that both scans all 50 doors at 90d and preserves precise
 * paired drill-down by reusing the proven history-graph.ts series logic.
 */
export const PROTOTYPE_RECOMMENDATION = {
  direction: 'overview-detail' as PrototypeVariantId,
  summary: 'Build Overview + detail: a fleet overview (min/max band, mean, and excursion markers per time bucket) above a selected-door detail panel with paired unit/product lines and placeholder threshold lines. Keep the heatmap’s at-a-glance excursion idea as markers in the overview rather than a separate colour grid.',
  rationale: [
    'Spots problems across all 50 doors at every preset (1/7/14/30/90d) without reading 50 charts or decoding colour scales.',
    'Detail drill-down reuses the existing exact/hourly series logic in history-graph.ts, so gaps, empty cells, and voided points keep their established meanings.',
    'Heatmap stays a credible alternative for long-range pattern spotting, but colour-only encoding and mixed unit-type scales weaken it as the primary view; small multiples cost the most to render; multi-row lines already fail beyond a few doors.',
  ],
};
