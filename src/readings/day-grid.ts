// Shared day-grid builder for print-by-day and Excel export (issue #146).
//
// Consumes already-decrypted sessions plus the effective layout per date
// and produces one grid per day: sections in range order, recorder rows
// under their section, and the local day's hour slots split into unit
// (temp) and prod (product) sub-columns side by side. Both the generated
// print document and the Excel workbook render this model, so their
// grids cannot drift. Days and labels are local; slots remain
// UTC-aligned instants. Print additionally compacts a day to its
// first-to-last session hours (see `sessionHourSlots`, from PR #161);
// Excel keeps the full local day.
//
// Row identity is the recorder row number in every layout version
// (#168 sections): a row's cells always come from that row, and the
// section grouping is the one in effect at the day's start (rows first
// covered by a layout that becomes effective mid-day join under that
// layout's section). Days before the first layout version fall back to
// that earliest version's sections, so historical printouts still
// carry section names; between versions the effective-dated
// resolution is unchanged. Rows with data outside every section
// render in an unnamed trailing group instead of being dropped; with
// no layout at all, rows fall back to the recorder row numbers
// present in the day's sessions.
//
// Same-hour conflicts mirror the hourly view (#26) exactly: the builder
// reuses `buildHourlySeries`, so the latest `recordedAt` per cell wins
// independently for unit and prod, ties go to the later history position,
// and the winning session cell's void state decides the printed marker.
// Backfill sessions (#145) are timestamped at the hour start, so they
// never beat a normal in-hour recording for the same cell, and backfill
// provenance is never shown in print/export.
//
// The picker range is capped at 7 days (one page/sheet per day) and days
// outside the retained window or in the future produce no grid.

import {
  buildHourlySeries,
  hourStartIso,
  type HourlyPoint,
  type HourlySessionInput,
} from './hourly-view.js';
import {
  HISTORY_RETENTION_MS,
} from './history-graph.js';
import {
  formatLocalDateTime,
  localDayHourSlots,
  localDayKey,
  parseLocalDateInput,
} from './day-graph.js';
import {
  layoutEffectiveAt,
  sortLayoutVersions,
  type LayoutVersion,
} from './layouts.js';

export const MAX_PRINT_DAYS = 7;
export const UNIT_SUBCOLUMN_LABEL = 'unit';
export const PROD_SUBCOLUMN_LABEL = 'prod';
export const EMPTY_CELL_MARKER = 'E';
export const MISSING_CELL_MARKER = '—';
export const VOIDED_SUFFIX = '†';
export const INITIALS_ROW_LABEL = 'Initials';
export const DAY_GRID_LEGEND =
  'unit = temp · prod = product · E = empty · — = not recorded · † = voided';

export type DayGridSessionInput = HourlySessionInput;

export type DayGridCellKind = 'value' | 'empty' | 'missing';

export type DayGridCell = {
  kind: DayGridCellKind;
  value: number | null;
  voided: boolean;
  recordedAt: string | null;
  sessionId: string | null;
};

export type DayGridHour = {
  hourSlot: string;
  hour: number;
  label: string;
  temp: DayGridCell;
  product: DayGridCell;
};

/** One recorder row in a day grid; the row number is its identity and label. */
export type DayGridRow = {
  row: number;
  rowLabel: string;
  hours: DayGridHour[];
};

/** Rows grouped under one layout section (null name = unnamed trailing group). */
export type DayGridSection = {
  sectionName: string | null;
  rows: DayGridRow[];
};

export type DayGridDay = {
  day: string;
  layoutVersion: number | null;
  hourSlots: string[];
  /** Sorted unique floored session slots inside this day (print compaction bounds; PR #161). */
  sessionHourSlots: string[];
  sections: DayGridSection[];
};

export type PrintDayRange = {
  fromDay: string;
  toDay: string;
  days: string[];
  clamped: boolean;
};

/** Display text for one cell: value, `E`, `—`, with `†` when voided. */
export function formatDayGridCell(cell: DayGridCell): string {
  if (cell.kind === 'missing') return MISSING_CELL_MARKER;
  const base = cell.kind === 'value' ? String(cell.value) : EMPTY_CELL_MARKER;
  return cell.voided ? `${base}${VOIDED_SUFFIX}` : base;
}

/** Marker category for styling: voided wins over value/empty. */
export function dayGridCellMarker(cell: DayGridCell): DayGridCellKind | 'voided' {
  if (cell.voided && cell.kind !== 'missing') return 'voided';
  return cell.kind;
}

/** `HH:MM` local label for an hour slot. */
export function dayGridHourLabel(hourSlot: string): string {
  const ms = Date.parse(hourSlot);
  if (Number.isNaN(ms)) return `${hourSlot.slice(11, 13)}:00`;
  return formatLocalDateTime(ms).slice(11);
}

/**
 * Clamp a requested print range to at most `MAX_PRINT_DAYS` days inside
 * the retained window ending today (local). Invalid or reversed inputs
 * yield no days. `clamped` reports whether any requested day was dropped
 * or capped, so the picker can say so instead of silently widening.
 */
export function clampPrintDayRange(
  fromDay: string,
  toDay: string,
  nowMs: number = Date.now(),
): PrintDayRange {
  const fromMs = parseLocalDateInput(fromDay);
  const toMs = parseLocalDateInput(toDay);
  if (fromMs === null || toMs === null || fromMs > toMs) {
    return { fromDay, toDay, days: [], clamped: false };
  }
  const retentionStartMs = nowMs - HISTORY_RETENTION_MS;
  const [fromYear, fromMonth, fromDate] = fromDay.split('-').map(Number);
  const [toYear, toMonth, toDateNum] = toDay.split('-').map(Number);
  const enumerated: string[] = [];
  for (let cursor = new Date(fromYear, fromMonth - 1, fromDate);
    cursor <= new Date(toYear, toMonth - 1, toDateNum);
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)) {
    enumerated.push(localDayKey(cursor.toISOString()) as string);
  }
  const retained = enumerated.filter(day => {
    const dayStartMs = parseLocalDateInput(day) as number;
    const [year, month, date] = day.split('-').map(Number);
    const dayEndMs = new Date(year, month - 1, date + 1).getTime();
    return dayEndMs > retentionStartMs && dayStartMs <= nowMs;
  });
  const days = retained.slice(0, MAX_PRINT_DAYS);
  return {
    fromDay: days[0] ?? fromDay,
    toDay: days[days.length - 1] ?? toDay,
    days,
    clamped: days.length !== enumerated.length,
  };
}

function missingCell(): DayGridCell {
  return { kind: 'missing', value: null, voided: false, recordedAt: null, sessionId: null };
}

function toDayGridCell(point: HourlyPoint | undefined): DayGridCell {
  if (!point || point.kind === 'gap') return missingCell();
  if (point.kind === 'value') {
    return {
      kind: 'value', value: point.value, voided: point.voided,
      recordedAt: point.recordedAt, sessionId: point.sessionId,
    };
  }
  return {
    kind: 'empty', value: null, voided: point.voided,
    recordedAt: point.recordedAt, sessionId: point.sessionId,
  };
}

type RowDraft = {
  row: number;
  sectionName: string | null;
  encounter: number;
};

function buildDayGrid(
  day: string,
  sessions: readonly DayGridSessionInput[],
  layouts: readonly LayoutVersion[],
): DayGridDay {
  const hourSlots = localDayHourSlots(day);
  const dayStartMs = parseLocalDateInput(day);
  const effectiveAtDayStart = dayStartMs !== null
    ? layoutEffectiveAt(layouts, new Date(dayStartMs).toISOString())
    : null;
  // Pre-first-version days fall back to the earliest version's
  // sections (print/Excel grids only); see the header note.
  const dayLayout = effectiveAtDayStart ?? sortLayoutVersions(layouts)[0] ?? null;

  const drafts = new Map<number, RowDraft>();
  let encounter = 0;
  const addRow = (row: number, sectionName: string | null) => {
    if (!drafts.has(row)) drafts.set(row, { row, sectionName, encounter: encounter++ });
  };
  const addLayoutRows = (layout: LayoutVersion) => {
    const ordered = [...layout.sections].sort((a, b) => a.fromRow - b.fromRow || a.toRow - b.toRow);
    for (const section of ordered) {
      for (let row = section.fromRow; row <= section.toRow; row += 1) {
        addRow(row, section.name);
      }
    }
  };

  if (dayLayout) addLayoutRows(dayLayout);
  // Rows that only become sectioned during this day (mid-day layout
  // change) join the grid through the layout in effect at their hour.
  for (const slot of hourSlots) {
    const layout = layoutEffectiveAt(layouts, slot);
    if (!layout || layout === dayLayout) continue;
    addLayoutRows(layout);
  }
  // Rows with data in this day that no section covers join the unnamed
  // trailing group (never silently dropped). With no layout at all this
  // is exactly the row-number fallback: only rows present in sessions.
  const dataRows = new Set<number>();
  for (const session of sessions) {
    if (!hourSlots.includes(hourStartIso(session.hourSlot) ?? '')) continue;
    for (const row of session.payload.rows) dataRows.add(row.number);
  }
  for (const row of [...dataRows].sort((a, b) => a - b)) addRow(row, null);

  const seriesByRow = new Map<number, ReturnType<typeof buildHourlySeries>>();
  for (const row of drafts.keys()) {
    seriesByRow.set(row, buildHourlySeries(sessions, row, hourSlots));
  }

  const daySectionOrder = new Map<string, number>();
  if (dayLayout) {
    [...dayLayout.sections]
      .sort((a, b) => a.fromRow - b.fromRow || a.toRow - b.toRow)
      .forEach((section, index) => {
        if (!daySectionOrder.has(section.name)) daySectionOrder.set(section.name, index);
      });
  }
  const sectionsByKey = new Map<string, DayGridSection & { encounter: number; order: number }>();
  for (const draft of drafts.values()) {
    const key = draft.sectionName ?? '';
    const section = sectionsByKey.get(key) ?? {
      sectionName: draft.sectionName,
      rows: [],
      encounter: draft.encounter,
      order: draft.sectionName !== null && daySectionOrder.has(draft.sectionName)
        ? daySectionOrder.get(draft.sectionName) as number
        : Number.MAX_SAFE_INTEGER,
    };
    if (!sectionsByKey.has(key)) sectionsByKey.set(key, section);
    const series = seriesByRow.get(draft.row);
    const hours: DayGridHour[] = hourSlots.map((hourSlot, index) => ({
      hourSlot,
      hour: new Date(hourSlot).getHours(),
      label: dayGridHourLabel(hourSlot),
      temp: toDayGridCell(series?.[index]?.temp),
      product: toDayGridCell(series?.[index]?.product),
    }));
    section.rows.push({ row: draft.row, rowLabel: String(draft.row), hours });
  }

  const sections = [...sectionsByKey.values()]
    .sort((a, b) => {
      if (a.sectionName === null) return 1;
      if (b.sectionName === null) return -1;
      return a.order !== b.order ? a.order - b.order : a.encounter - b.encounter;
    })
    .map(section => ({
      sectionName: section.sectionName,
      rows: [...section.rows].sort((a, b) => a.row - b.row),
    }));

  const slotSet = new Set(hourSlots);
  const sessionSlotSet = new Set<string>();
  for (const session of sessions) {
    const floored = hourStartIso(session.hourSlot);
    if (floored && slotSet.has(floored)) sessionSlotSet.add(floored);
  }
  const sessionHourSlots = [...sessionSlotSet].sort();
  return { day, layoutVersion: dayLayout?.layoutVersion ?? null, hourSlots, sessionHourSlots, sections };
}

/**
 * Build one print/Excel grid per day in the clamped range. Sessions
 * outside the range are ignored by the hourly merge; days with no
 * sessions still render (every cell missing) when a layout exists, and
 * render empty when neither layout nor sessions name any row.
 */
export function buildDayGrids(
  sessions: readonly DayGridSessionInput[],
  layouts: readonly LayoutVersion[],
  range: { fromDay: string; toDay: string },
  options: { nowMs?: number } = {},
): DayGridDay[] {
  const { days } = clampPrintDayRange(range.fromDay, range.toDay, options.nowMs ?? Date.now());
  return days.map(day => buildDayGrid(day, sessions, layouts));
}
