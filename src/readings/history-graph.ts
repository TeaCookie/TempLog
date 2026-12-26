// Chosen-row history graph logic (issues #25-#27, spec Section 8.3).
//
// Pure presentation logic over already-decrypted session payloads: the
// manager browser decrypts, then this module chooses the range, reduces
// hourly readings, marks gaps/empty/voided points, and chunks decryption
// work so a 90-day history stays responsive. Nothing here sends plaintext
// to the server or fetches beyond the retained window.
//
// Void handling follows voiding.ts (spec Sections 8.1-8.4): voided points
// stay visible as faded markers but never join the counted line, and
// restoring a cell returns its readings to the line immediately.

import { isVoided, type ReadingField, type SessionCell, type SessionPayload } from './voiding';

export const HISTORY_RETENTION_DAYS = 90;
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
/** Upper bound on hourly slots a single graph enumerates (90 days plus slack). */
export const MAX_HOURLY_SLOTS = 24 * 92;
/** Sessions decrypted per chunk before the UI gets a chance to repaint. */
export const DECRYPT_CHUNK_SIZE = 20;

/** Start of the retained window: hour slots before this are expired (#35). */
export function historyRetentionStartMs(nowMs: number): number {
  return nowMs - HISTORY_RETENTION_MS;
}

export function startOfUtcHourMs(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function ceilToUtcHourMs(ms: number): number {
  return Math.ceil(ms / HOUR_MS) * HOUR_MS;
}

export type HistoryRange = { fromMs: number; toMs: number; clamped: boolean };

/**
 * Clamp a requested [fromMs, toMs) range to the retained window ending at
 * `nowMs` (the #35 retention bound). Bounds snap outward to whole hours so
 * hour slots on the edges are included. `clamped` reports whether either
 * bound moved; callers surface that instead of silently widening a fetch.
 */
export function clampHistoryRange(fromMs: number, toMs: number, nowMs: number): HistoryRange {
  const windowStart = historyRetentionStartMs(nowMs);
  const windowEnd = ceilToUtcHourMs(nowMs);
  const clampedFrom = Math.min(Math.max(startOfUtcHourMs(fromMs), windowStart), windowEnd);
  const clampedTo = Math.min(Math.max(ceilToUtcHourMs(toMs), windowStart), windowEnd);
  return {
    fromMs: clampedFrom,
    toMs: clampedTo,
    clamped: clampedFrom !== fromMs || clampedTo !== toMs,
  };
}

/** Parse a YYYY-MM-DD date input as UTC midnight, or null when not a real date. */
export function parseUtcDateInput(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const parsed = new Date(ms);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
  return ms;
}

/** Format epoch ms as the YYYY-MM-DD value of a date input (UTC). */
export function formatUtcDateInput(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${date.getUTCFullYear()}-${month}-${day}`;
}

/**
 * Convert from/to date inputs to a half-open ms range: from the start of
 * the first day to the start of the day after the last day. Null when
 * either input is not a real date or the range is reversed.
 */
export function dateRangeToMs(fromValue: string, toValue: string): { fromMs: number; toMs: number } | null {
  const fromMs = parseUtcDateInput(fromValue);
  const toDayMs = parseUtcDateInput(toValue);
  if (fromMs === null || toDayMs === null) return null;
  const toMs = toDayMs + 24 * HOUR_MS;
  if (fromMs >= toMs) return null;
  return { fromMs, toMs };
}

/** The manager sessions path for one history range (plus the wrap filter). */
export function historySessionsPath(range: { fromMs: number; toMs: number }, managerIdentityId?: string): string {
  const params = new URLSearchParams({
    from: new Date(range.fromMs).toISOString(),
    to: new Date(range.toMs).toISOString(),
  });
  if (managerIdentityId) params.set('managerIdentityId', managerIdentityId);
  return `/api/sessions?${params.toString()}`;
}

/** Cache key for a decrypted payload: a newer snapshot version re-decrypts. */
export function graphSessionCacheKey(sessionId: string, snapshotVersion: number): string {
  return `${sessionId}:${snapshotVersion}`;
}

/** Structural check for a decrypted session payload (shared with the session list view). */
export function isSessionPayload(value: unknown): value is SessionPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<SessionPayload>;
  return payload.version === 1 && typeof payload.hourSlot === 'string' && Array.isArray(payload.rows) &&
    payload.rows.length === 50 && payload.rows.every((row, index) =>
      row && row.number === index + 1 && row.temp && row.product &&
      Array.isArray(row.temp.history) && Array.isArray(row.product.history));
}

export type GraphMode = 'exact' | 'hourly';

export type GraphPointKind = 'value' | 'voided' | 'empty' | 'missing';

export type GraphPoint = {
  /** Plotting time: the recording time in exact view, the hour slot in hourly view. */
  tMs: number;
  hourSlotMs: number;
  value: number | null;
  kind: GraphPointKind;
};

export type FieldSeries = {
  field: ReadingField;
  points: GraphPoint[];
  /** Counted numeric readings (recorded and not voided). */
  counted: number;
  /** Numeric readings excluded because their cell is voided. */
  voided: number;
  /** Cells explicitly marked empty; distinct from missed readings. */
  empty: number;
  /** Hourly slots with no reading (gaps). Always 0 in exact view. */
  missing: number;
};

export type RowSeries = {
  rowNumber: number;
  temp: FieldSeries;
  product: FieldSeries;
};

export type GraphSession = {
  hourSlot: string;
  payload: SessionPayload;
  voids: ReadonlySet<string>;
};

function emptySeries(field: ReadingField): FieldSeries {
  return { field, points: [], counted: 0, voided: 0, empty: 0, missing: 0 };
}

function countPoint(series: FieldSeries, point: GraphPoint): void {
  series.points.push(point);
  if (point.kind === 'value') series.counted += 1;
  else if (point.kind === 'voided') series.voided += 1;
  else if (point.kind === 'empty') series.empty += 1;
  else series.missing += 1;
}

function cellOf(payload: SessionPayload, rowNumber: number, field: ReadingField): SessionCell | undefined {
  return payload.rows.find(row => row.number === rowNumber)?.[field];
}

function byRecordedAt(a: { recordedAt: string }, b: { recordedAt: string }): number {
  return Date.parse(a.recordedAt) - Date.parse(b.recordedAt);
}

function exactFieldSeries(sessions: readonly GraphSession[], rowNumber: number, field: ReadingField): FieldSeries {
  const series = emptySeries(field);
  for (const session of sessions) {
    const cell = cellOf(session.payload, rowNumber, field);
    if (!cell) continue;
    const hourSlotMs = Date.parse(session.payload.hourSlot);
    const voided = isVoided(session.voids, rowNumber, field);
    const history = [...cell.history].sort(byRecordedAt);
    if (history.length === 0) {
      if (cell.state === 'value' && typeof cell.value === 'number' && !Number.isNaN(hourSlotMs)) {
        countPoint(series, { tMs: hourSlotMs, hourSlotMs, value: cell.value, kind: voided ? 'voided' : 'value' });
      }
      continue;
    }
    for (const change of history) {
      const tMs = Date.parse(change.recordedAt);
      if (Number.isNaN(tMs) || Number.isNaN(hourSlotMs)) continue;
      if (change.state === 'value') {
        countPoint(series, { tMs, hourSlotMs, value: change.value, kind: voided ? 'voided' : 'value' });
      } else {
        countPoint(series, { tMs, hourSlotMs, value: null, kind: 'empty' });
      }
    }
  }
  // Stable sort keeps same-instant readings from two recorders in session order.
  series.points.sort((a, b) => a.tMs - b.tMs);
  return series;
}

function hourlyFieldSeries(
  sessionsBySlot: Map<number, GraphSession[]>,
  rowNumber: number,
  field: ReadingField,
  slots: readonly number[],
): FieldSeries {
  const series = emptySeries(field);
  for (const slotMs of slots) {
    const candidates = sessionsBySlot.get(slotMs) ?? [];
    let winner: { change: SessionCell['history'][number]; voided: boolean } | null = null;
    let winnerMs = -Infinity;
    for (const session of candidates) {
      const cell = cellOf(session.payload, rowNumber, field);
      if (!cell || cell.history.length === 0) continue;
      const latest = [...cell.history].sort(byRecordedAt)[cell.history.length - 1];
      const latestMs = Date.parse(latest.recordedAt);
      if (Number.isNaN(latestMs)) continue;
      if (latestMs >= winnerMs) {
        winnerMs = latestMs;
        winner = { change: latest, voided: isVoided(session.voids, rowNumber, field) };
      }
    }
    if (!winner) {
      countPoint(series, { tMs: slotMs, hourSlotMs: slotMs, value: null, kind: 'missing' });
    } else if (winner.change.state === 'value') {
      countPoint(series, { tMs: slotMs, hourSlotMs: slotMs, value: winner.change.value, kind: winner.voided ? 'voided' : 'value' });
    } else {
      countPoint(series, { tMs: slotMs, hourSlotMs: slotMs, value: null, kind: 'empty' });
    }
  }
  return series;
}

/**
 * Build the temp/product series for one row.
 *
 * Exact view shows every recorded change, so readings from two recorders
 * in the same hour both appear. Hourly view shows the latest reading per
 * hour slot and leaves missed hours as gaps; an explicitly empty cell is
 * its own point kind, never conflated with a missed reading. Voided
 * readings are flagged `voided` (faded markers, excluded from the line).
 *
 * Hourly slots are enumerated from `rangeMs` when given (clamped ranges
 * span at most the retention window), otherwise from the slots present.
 */
export function buildRowSeries(
  sessions: readonly GraphSession[],
  rowNumber: number,
  mode: GraphMode,
  rangeMs?: { fromMs: number; toMs: number },
): RowSeries {
  if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > 50) {
    throw new RangeError('A history row must be between 1 and 50');
  }
  const sorted = [...sessions].sort((a, b) => Date.parse(a.hourSlot) - Date.parse(b.hourSlot));
  if (mode === 'exact') {
    return {
      rowNumber,
      temp: exactFieldSeries(sorted, rowNumber, 'temp'),
      product: exactFieldSeries(sorted, rowNumber, 'product'),
    };
  }
  const sessionsBySlot = new Map<number, GraphSession[]>();
  for (const session of sorted) {
    const slotMs = startOfUtcHourMs(Date.parse(session.payload.hourSlot));
    if (Number.isNaN(slotMs)) continue;
    const list = sessionsBySlot.get(slotMs) ?? [];
    list.push(session);
    sessionsBySlot.set(slotMs, list);
  }
  let slots: number[];
  if (rangeMs) {
    slots = [];
    const start = startOfUtcHourMs(rangeMs.fromMs);
    const end = startOfUtcHourMs(rangeMs.toMs);
    for (let slotMs = start; slotMs < end && slots.length < MAX_HOURLY_SLOTS; slotMs += HOUR_MS) {
      slots.push(slotMs);
    }
  } else {
    slots = [...sessionsBySlot.keys()].sort((a, b) => a - b);
  }
  return {
    rowNumber,
    temp: hourlyFieldSeries(sessionsBySlot, rowNumber, 'temp', slots),
    product: hourlyFieldSeries(sessionsBySlot, rowNumber, 'product', slots),
  };
}

/** Split counted points into drawable runs, breaking at gaps, empties, and voided points. */
export function splitCountedRuns(points: readonly GraphPoint[]): GraphPoint[][] {
  const runs: GraphPoint[][] = [];
  let current: GraphPoint[] = [];
  for (const point of points) {
    if (point.kind === 'value' && point.value !== null) {
      current.push(point);
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

export type RowRank = {
  rowNumber: number;
  /** Counted points strictly above their field upper limit, both fields combined. */
  excursions: number;
  /** Highest counted value minus its upper limit across both fields (negative = never crossed); null when nothing counted or no limit applies. */
  worstMargin: number | null;
  /** Biggest counted min-to-max swing across both fields in range; null when nothing counted. Fallback ranking signal when no limit applies. */
  span: number | null;
  crossed: boolean;
};

/**
 * Rank rows by attention needed against per-field upper limits: any row
 * that actually crossed a limit outranks every row that never crossed,
 * however close the latter ran. Within the crossed tier, excursion
 * count then worst margin decide; within the clean tier, closest
 * approach first. Rows with no applicable limit (null margin) rank
 * below limited rows by their biggest min-to-max swing in range, so an
 * unconfigured fleet still ranks by most extreme behaviour instead of
 * falling back to row order. `thresholdMaxFor` resolves the upper
 * limit per point, so layout or unit-type changes mid-range are
 * honoured per hour slot.
 */
export function rankRowSeries(
  allSeries: readonly RowSeries[],
  thresholdMaxFor: (rowNumber: number, field: ReadingField, hourSlotMs: number) => number | null,
): RowRank[] {
  const ranks = allSeries.map(series => {
    let excursions = 0;
    let worstMargin: number | null = null;
    let minValue: number | null = null;
    let maxValue: number | null = null;
    const fields = [
      { series: series.temp, field: 'temp' as ReadingField },
      { series: series.product, field: 'product' as ReadingField },
    ];
    for (const { series: fieldSeries, field } of fields) {
      for (const point of fieldSeries.points) {
        if (point.kind !== 'value' || point.value === null) continue;
        if (minValue === null || point.value < minValue) minValue = point.value;
        if (maxValue === null || point.value > maxValue) maxValue = point.value;
        const threshold = thresholdMaxFor(series.rowNumber, field, point.hourSlotMs);
        if (threshold === null) continue;
        const margin = point.value - threshold;
        if (worstMargin === null || margin > worstMargin) worstMargin = margin;
        if (margin > 0) excursions += 1;
      }
    }
    return {
      rowNumber: series.rowNumber,
      excursions,
      worstMargin,
      span: minValue !== null && maxValue !== null ? maxValue - minValue : null,
      crossed: excursions > 0,
    };
  });
  return ranks.sort((a, b) => {
    if (a.crossed !== b.crossed) return a.crossed ? -1 : 1;
    if (a.crossed && a.excursions !== b.excursions) return b.excursions - a.excursions;
    const aMargin = a.worstMargin ?? -Infinity;
    const bMargin = b.worstMargin ?? -Infinity;
    if (aMargin !== bMargin) return bMargin - aMargin;
    const aSpan = a.span ?? -Infinity;
    const bSpan = b.span ?? -Infinity;
    if (aSpan !== bSpan) return bSpan - aSpan;
    return a.rowNumber - b.rowNumber;
  });
}

/**
 * Value bounds over counted numeric points. Voided readings are
 * excluded: they are often sign-flipped mistakes whose extremes would
 * squish the counted range (charts clamp off-scale voided markers to
 * the plot edge instead). When nothing counted exists but voided
 * numerics do, fall back to voided bounds so a voids-only row still
 * renders instead of vanishing.
 */
export function seriesValueBounds(...seriesList: readonly FieldSeries[]): { min: number; max: number } | null {
  let countedMin = Infinity;
  let countedMax = -Infinity;
  let voidedMin = Infinity;
  let voidedMax = -Infinity;
  for (const series of seriesList) {
    for (const point of series.points) {
      if (point.value === null) continue;
      if (point.kind === 'voided') {
        if (point.value < voidedMin) voidedMin = point.value;
        if (point.value > voidedMax) voidedMax = point.value;
      } else if (point.kind === 'value') {
        if (point.value < countedMin) countedMin = point.value;
        if (point.value > countedMax) countedMax = point.value;
      }
    }
  }
  if (countedMin !== Infinity) return { min: countedMin, max: countedMax };
  return voidedMin === Infinity ? null : { min: voidedMin, max: voidedMax };
}

/** Minimum chart-space gap (px) between the unit/product limit labels before they overlap. */
const LIMIT_LABEL_MIN_GAP_PX = 14;

/**
 * Side for the unit-limit label in the detail chart: both limit labels
 * are right-anchored by default, so when the unit and product limit
 * lines sit closer than the label height the unit label moves to the
 * left end of its line instead of colliding with the product label.
 */
export function unitLimitLabelSide(unitY: number | null, productY: number | null): 'left' | 'right' {
  if (unitY === null || productY === null) return 'right';
  return Math.abs(unitY - productY) < LIMIT_LABEL_MIN_GAP_PX ? 'left' : 'right';
}

export type DecryptChunkOptions = {
  chunkSize?: number;
  onProgress?: (done: number, total: number) => void;
  /** Awaited between chunks so the browser can repaint; injectable in tests. */
  yieldControl?: () => Promise<void>;
};

function defaultYield(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * Decrypt sessions chunk by chunk, yielding to the event loop between
 * chunks so the page stays responsive over a 90-day history. Items whose
 * decryption fails resolve to null in place; order is preserved.
 */
export async function decryptInChunks<T, R>(
  items: readonly T[],
  decrypt: (item: T, index: number) => Promise<R | null>,
  options: DecryptChunkOptions = {},
): Promise<Array<R | null>> {
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? DECRYPT_CHUNK_SIZE));
  const yieldControl = options.yieldControl ?? defaultYield;
  const results: Array<R | null> = new Array(items.length).fill(null);
  for (let start = 0; start < items.length; start += chunkSize) {
    const chunk = items.slice(start, start + chunkSize);
    const decrypted = await Promise.all(chunk.map(async (item, offset) => {
      try { return await decrypt(item, start + offset); }
      catch { return null; }
    }));
    decrypted.forEach((value, offset) => { results[start + offset] = value; });
    const done = Math.min(start + chunkSize, items.length);
    options.onProgress?.(done, items.length);
    if (done < items.length) await yieldControl();
  }
  return results;
}
