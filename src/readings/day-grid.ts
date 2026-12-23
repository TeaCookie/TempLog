// Shared day-grid builder for print-by-day and Excel export (issue #146).
//
// Consumes already-decrypted sessions plus the effective layout per date
// and produces one grid per day: housings in layout order, doors under
// their housing, and the local day's hour slots split into unit (temp)
// and prod (product) sub-columns side by side. Both the generated print
// document and the Excel workbook render this model, so their grids
// cannot drift. Days and labels are local; slots remain UTC-aligned
// instants. Print additionally compacts a day to its first-to-last
// session hours (see `sessionHourSlots`, from PR #161); Excel keeps the
// full local day.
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

export type DayGridDoor = {
  doorId: string | null;
  doorLabel: string;
  /** Representative recorder row (effective-layout row, or fallback row). */
  row: number | null;
  hours: DayGridHour[];
};

export type DayGridSection = {
  housingId: string | null;
  housingLabel: string | null;
  doors: DayGridDoor[];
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

type DoorDraft = {
  doorId: string | null;
  doorLabel: string;
  housingId: string | null;
  housingLabel: string | null;
  row: number | null;
  encounter: number;
};

function buildDayGrid(
  day: string,
  sessions: readonly DayGridSessionInput[],
  layouts: readonly LayoutVersion[],
): DayGridDay {
  const hourSlots = localDayHourSlots(day);
  const dayStartMs = parseLocalDateInput(day);
  const dayLayout = dayStartMs !== null
    ? layoutEffectiveAt(layouts, new Date(dayStartMs).toISOString())
    : undefined;

  const drafts = new Map<string, DoorDraft>();
  let encounter = 0;
  const addDoor = (draft: Omit<DoorDraft, 'encounter'>) => {
    const key = draft.doorId ?? `row:${draft.row}`;
    if (!drafts.has(key)) drafts.set(key, { ...draft, encounter: encounter++ });
  };

  if (dayLayout) {
    const housingById = new Map(dayLayout.housings.map(h => [h.housingId, h]));
    for (const door of dayLayout.doors) {
      const mapping = dayLayout.rowToDoor.find(entry => entry.doorId === door.doorId);
      if (!mapping) continue;
      const housing = housingById.get(door.housingId);
      addDoor({
        doorId: door.doorId, doorLabel: door.label, row: mapping.row,
        housingId: housing?.housingId ?? null, housingLabel: housing?.label ?? null,
      });
    }
  }
  // Doors that only become effective during this day (mid-day layout
  // change) join the grid through the layout in effect at their hour.
  for (const slot of hourSlots) {
    const layout = layoutEffectiveAt(layouts, slot);
    if (!layout || layout === dayLayout) continue;
    const housingById = new Map(layout.housings.map(h => [h.housingId, h]));
    for (const mapping of layout.rowToDoor) {
      const door = layout.doors.find(entry => entry.doorId === mapping.doorId);
      if (!door) continue;
      const housing = housingById.get(door.housingId);
      addDoor({
        doorId: door.doorId, doorLabel: door.label, row: mapping.row,
        housingId: housing?.housingId ?? null, housingLabel: housing?.label ?? null,
      });
    }
  }
  if (drafts.size === 0) {
    const rows = new Set<number>();
    for (const session of sessions) {
      if (!hourSlots.includes(hourStartIso(session.hourSlot) ?? '')) continue;
      for (const row of session.payload.rows) rows.add(row.number);
    }
    for (const row of [...rows].sort((a, b) => a - b)) {
      addDoor({
        doorId: null, doorLabel: String(row), row,
        housingId: null, housingLabel: null,
      });
    }
  }

  const rowForDoorHour = (draft: DoorDraft, hourSlot: string): number | null => {
    if (draft.doorId === null) return draft.row;
    const layout = layoutEffectiveAt(layouts, hourSlot);
    const mapping = layout?.rowToDoor.find(entry => entry.doorId === draft.doorId);
    return mapping?.row ?? draft.row;
  };

  const neededRows = new Set<number>();
  for (const draft of drafts.values()) {
    for (const slot of hourSlots) {
      const row = rowForDoorHour(draft, slot);
      if (row !== null) neededRows.add(row);
    }
  }
  const seriesByRow = new Map<number, ReturnType<typeof buildHourlySeries>>();
  for (const row of neededRows) {
    seriesByRow.set(row, buildHourlySeries(sessions, row, hourSlots));
  }

  const sectionsByKey = new Map<string, DayGridSection & { encounter: number }>();
  for (const draft of drafts.values()) {
    const key = draft.housingId ?? '';
    const section = sectionsByKey.get(key) ?? {
      housingId: draft.housingId, housingLabel: draft.housingLabel,
      doors: [], encounter: draft.encounter,
    };
    if (!sectionsByKey.has(key)) sectionsByKey.set(key, section);
    const hours: DayGridHour[] = hourSlots.map((hourSlot, index) => {
      const row = rowForDoorHour(draft, hourSlot);
      const locked = row !== null ? seriesByRow.get(row)?.[index] : undefined;
      return {
        hourSlot,
        hour: new Date(hourSlot).getHours(),
        label: dayGridHourLabel(hourSlot),
        temp: toDayGridCell(locked?.temp),
        product: toDayGridCell(locked?.product),
      };
    });
    section.doors.push({
      doorId: draft.doorId, doorLabel: draft.doorLabel, row: draft.row, hours,
    });
  }

  const dayHousingOrder = new Map(
    (dayLayout?.housings ?? []).map((housing, index) => [housing.housingId, index]),
  );
  const sections = [...sectionsByKey.values()]
    .sort((a, b) => {
      const aOrder = a.housingId !== null && dayHousingOrder.has(a.housingId)
        ? dayHousingOrder.get(a.housingId) as number : Number.MAX_SAFE_INTEGER;
      const bOrder = b.housingId !== null && dayHousingOrder.has(b.housingId)
        ? dayHousingOrder.get(b.housingId) as number : Number.MAX_SAFE_INTEGER;
      if (a.housingId === null) return 1;
      if (b.housingId === null) return -1;
      return aOrder !== bOrder ? aOrder - bOrder : a.encounter - b.encounter;
    })
    .map(section => ({
      housingId: section.housingId,
      housingLabel: section.housingLabel,
      doors: [...section.doors].sort((a, b) =>
        (a.row ?? Number.MAX_SAFE_INTEGER) - (b.row ?? Number.MAX_SAFE_INTEGER) ||
        a.doorLabel.localeCompare(b.doorLabel)),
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
 * render empty when neither layout nor sessions name any door.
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

