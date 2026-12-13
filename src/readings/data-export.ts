import {
  isCountedValue,
  isVoided,
  voidKeySet,
  type ReadingField,
  type SessionCell,
  type SessionPayload,
  type VoidAnnotation,
} from './voiding';

/**
 * Client-side data export (issue #34, spec Sections 8.3 and 8.6).
 *
 * The export runs entirely on the admin device from sessions already
 * decrypted in memory. No server export endpoint exists and no plaintext
 * reading ever leaves the device except in the file the admin chooses to
 * download. Every exported reading carries its value, its recorded time,
 * its row number and its door ID, so the file stands alone as the admin's
 * own record.
 */

export type DoorResolver = (rowNumber: number) => string | undefined;

export type DoorMap =
  | Readonly<Record<number, string>>
  | ReadonlyMap<number, string>;

export type DoorSource = DoorMap | DoorResolver;

export type ExportSessionInput = {
  sessionId?: string;
  hourSlot?: string;
  payload: SessionPayload;
  /** Current void annotations, or a void key set from `voidKeySet`. */
  voids?: readonly VoidAnnotation[] | ReadonlySet<string>;
};

export type ExportOptions = {
  /**
   * Row number -> door ID mapping (#28 layouts). Rows that already carry a
   * `doorId` win over the map; unmapped rows fall back to the row number.
   */
  doors?: DoorSource;
  /** Include not-recorded cells as explicit empty readings. Default true. */
  includeNotRecorded?: boolean;
  /** ISO timestamp stamped on JSON exports. Defaults to now. */
  exportedAt?: string;
};

export type ExportReading = {
  hourSlot: string;
  sessionId: string;
  row: number;
  doorId: string;
  field: ReadingField;
  state: 'value' | 'empty' | 'not-recorded';
  value: number | null;
  recordedAt: string;
  voided: boolean;
  /** True only for the current reading of a non-voided value cell. */
  counted: boolean;
  /** True for the latest change of the cell (the current reading). */
  isCurrent: boolean;
  /** Position in the cell history; -1 when the cell has no history. */
  historyIndex: number;
};

const EXPORT_FIELDS: ReadingField[] = ['temp', 'product'];

/** Resolve the door ID for one row: payload `doorId`, then map, then row number. */
export function resolveDoorId(
  rowNumber: number,
  doors?: DoorSource,
  payloadDoorId?: string,
): string {
  if (payloadDoorId) return payloadDoorId;
  if (doors) {
    let mapped: string | undefined;
    if (typeof doors === 'function') mapped = doors(rowNumber);
    else if (doors instanceof Map) mapped = doors.get(rowNumber);
    else mapped = (doors as Readonly<Record<number, string>>)[rowNumber];
    if (mapped) return mapped;
  }
  return String(rowNumber);
}

function payloadDoorId(row: SessionPayload['rows'][number]): string | undefined {
  const doorId = (row as { doorId?: unknown }).doorId;
  return typeof doorId === 'string' && doorId.length > 0 ? doorId : undefined;
}

function normalizeVoids(
  voids: ExportSessionInput['voids'],
): ReadonlySet<string> {
  if (!voids) return new Set<string>();
  if (voids instanceof Set) return voids;
  return voidKeySet(voids as readonly VoidAnnotation[]);
}

function sortedHistory(cell: SessionCell): SessionCell['history'] {
  // Stable chronological order; unparseable times keep their stored order.
  return [...cell.history].sort((a, b) => {
    const at = Date.parse(a.recordedAt);
    const bt = Date.parse(b.recordedAt);
    if (Number.isNaN(at) || Number.isNaN(bt)) return 0;
    return at - bt;
  });
}

function sortedSessions(sessions: readonly ExportSessionInput[]): ExportSessionInput[] {
  return [...sessions].sort((a, b) => {
    const aSlot = a.hourSlot ?? a.payload.hourSlot;
    const bSlot = b.hourSlot ?? b.payload.hourSlot;
    const at = Date.parse(aSlot);
    const bt = Date.parse(bSlot);
    if (!Number.isNaN(at) && !Number.isNaN(bt)) return at - bt;
    return aSlot < bSlot ? -1 : aSlot > bSlot ? 1 : 0;
  });
}

function currentValue(cell: SessionCell): number | null {
  if (cell.state === 'value' && typeof cell.value === 'number') return cell.value;
  const history = sortedHistory(cell);
  const last = history[history.length - 1];
  return last?.state === 'value' ? last.value : null;
}

/**
 * Flatten decrypted sessions into exact readings: one entry per recorded
 * cell change, in hour-slot, row, field and time order. The current void
 * state is stamped on every entry (spec Section 8.3: new exports use the
 * current void state); only the current non-voided value counts, mirroring
 * `summarizeSession`.
 */
export function buildExportReadings(
  sessions: readonly ExportSessionInput[],
  options: ExportOptions = {},
): ExportReading[] {
  const includeNotRecorded = options.includeNotRecorded ?? true;
  const readings: ExportReading[] = [];
  for (const session of sortedSessions(sessions)) {
    const { payload } = session;
    const hourSlot = session.hourSlot ?? payload.hourSlot;
    const sessionId = session.sessionId ?? '';
    const voids = normalizeVoids(session.voids);
    const rows = [...payload.rows].sort((a, b) => a.number - b.number);
    for (const row of rows) {
      const doorId = resolveDoorId(row.number, options.doors, payloadDoorId(row));
      for (const field of EXPORT_FIELDS) {
        const cell = row[field];
        const voided = isVoided(voids, row.number, field);
        const history = sortedHistory(cell);
        if (history.length === 0) {
          if (cell.state === 'not-recorded' && !includeNotRecorded) continue;
          readings.push({
            hourSlot, sessionId, row: row.number, doorId, field,
            state: cell.state,
            value: currentValue(cell),
            recordedAt: '',
            voided,
            counted: isCountedValue(cell, voided),
            isCurrent: true,
            historyIndex: -1,
          });
          continue;
        }
        history.forEach((change, historyIndex) => {
          const isCurrent = historyIndex === history.length - 1;
          readings.push({
            hourSlot, sessionId, row: row.number, doorId, field,
            state: change.state,
            value: change.state === 'value' ? change.value : null,
            recordedAt: change.recordedAt,
            voided,
            counted: isCurrent && change.state === 'value' && !voided,
            isCurrent,
            historyIndex,
          });
        });
      }
    }
  }
  return readings;
}

export type ExportCell = {
  state: ExportReading['state'];
  value: number | null;
  recordedAt: string;
  voided: boolean;
  counted: boolean;
  history: Array<{ state: 'value'; value: number; recordedAt: string } | { state: 'empty'; recordedAt: string }>;
};

function exportCell(cell: SessionCell, voided: boolean): ExportCell {
  const history = sortedHistory(cell);
  const last = history[history.length - 1];
  return {
    state: cell.state,
    value: currentValue(cell),
    recordedAt: last?.recordedAt ?? '',
    voided,
    counted: isCountedValue(cell, voided),
    history: history.map(change => change.state === 'value'
      ? { state: 'value' as const, value: change.value, recordedAt: change.recordedAt }
      : { state: 'empty' as const, recordedAt: change.recordedAt }),
  };
}

export type JsonExport = {
  version: 1;
  format: 'templog-export';
  exportedAt: string;
  sessions: Array<{
    sessionId: string;
    hourSlot: string;
    rows: Array<{
      number: number;
      doorId: string;
      temp: ExportCell;
      product: ExportCell;
    }>;
  }>;
  readings: ExportReading[];
};

/** Structured export preserving the full decrypted payload shape. */
export function buildJsonExportObject(
  sessions: readonly ExportSessionInput[],
  options: ExportOptions = {},
): JsonExport {
  return {
    version: 1,
    format: 'templog-export',
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    sessions: sortedSessions(sessions).map(session => {
      const voids = normalizeVoids(session.voids);
      return {
        sessionId: session.sessionId ?? '',
        hourSlot: session.hourSlot ?? session.payload.hourSlot,
        rows: [...session.payload.rows]
          .sort((a, b) => a.number - b.number)
          .map(row => ({
            number: row.number,
            doorId: resolveDoorId(row.number, options.doors, payloadDoorId(row)),
            temp: exportCell(row.temp, isVoided(voids, row.number, 'temp')),
            product: exportCell(row.product, isVoided(voids, row.number, 'product')),
          })),
      };
    }),
    readings: buildExportReadings(sessions, options),
  };
}

export const CSV_HEADER = [
  'hourSlot', 'sessionId', 'row', 'doorId', 'field',
  'state', 'value', 'recordedAt', 'voided', 'counted', 'isCurrent',
] as const;

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

/** Render exact readings as CSV with one line per reading. */
export function readingsToCsv(readings: readonly ExportReading[]): string {
  const lines = [CSV_HEADER.join(',')];
  for (const reading of readings) {
    lines.push([
      csvField(reading.hourSlot),
      csvField(reading.sessionId),
      String(reading.row),
      csvField(reading.doorId),
      reading.field,
      reading.state,
      reading.value === null ? '' : String(reading.value),
      csvField(reading.recordedAt),
      String(reading.voided),
      String(reading.counted),
      String(reading.isCurrent),
    ].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** CSV export of decrypted sessions for spreadsheet or archive use. */
export function buildCsvExport(
  sessions: readonly ExportSessionInput[],
  options: ExportOptions = {},
): string {
  return readingsToCsv(buildExportReadings(sessions, options));
}

/** JSON export of decrypted sessions, preserving payloads and history. */
export function buildJsonExport(
  sessions: readonly ExportSessionInput[],
  options: ExportOptions = {},
): string {
  return JSON.stringify(buildJsonExportObject(sessions, options), null, 2) + '\n';
}

/** Date-stamped download name, for example `templog-export-2026-12-12.csv`. */
export function exportFilename(
  format: 'csv' | 'json',
  exportedAt: string = new Date().toISOString(),
): string {
  const at = Date.parse(exportedAt);
  const day = Number.isNaN(at) ? '' : '-' + new Date(at).toISOString().slice(0, 10);
  return `templog-export${day}.${format}`;
}

/**
 * Download an export file built on this device. Browser-only: the content
 * is created in memory and handed to the browser download manager; nothing
 * is uploaded anywhere.
 */
export function downloadExport(
  content: string,
  filename: string,
  mimeType: string = 'text/csv;charset=utf-8',
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('Export download is only available in the browser.');
  }
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

