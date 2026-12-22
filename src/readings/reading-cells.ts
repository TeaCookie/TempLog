import type {
  CellChange,
  LocalCells,
  ReadingField,
  RecordedCell,
} from './local-session-store';

/**
 * Pure reading-entry logic extracted from ReadingForm (issue #68):
 * validation, cell updates, focus movement, and manual save/advance rules.
 * No React, storage, or network access lives here, so every rule is unit
 * testable. The status strings are the recorder-facing messages the form
 * has always shown; the voice path (`applyVoiceNumber` in voice-entry.ts,
 * issue #19) delegates to `applyManualReading` here so both entry modes
 * share one save/advance implementation.
 */

export const ROW_COUNT = 50;
export const READING_FIELDS: ReadingField[] = ['temp', 'product'];

export type FocusedCell = { row: number; field: ReadingField };

export function changedCell(previous: RecordedCell | undefined, change: CellChange): RecordedCell {
  const history = [...(previous?.history ?? []), change];
  return change.state === 'value' ? { state: 'value', value: change.value, history } : { state: 'empty', history };
}

export function emptyCells(rowCount: number = ROW_COUNT): LocalCells {
  return Array.from({ length: rowCount }, () => ({}));
}

export function cellsHaveEntries(cells: LocalCells): boolean {
  return cells.some(row => READING_FIELDS.some(field => row[field] !== undefined));
}

export function fieldIndex(field: ReadingField): number {
  return READING_FIELDS.indexOf(field);
}

/** Bounded linear cell index -> row/field coordinate. */
export function cellAt(index: number, rowCount: number = ROW_COUNT): FocusedCell {
  const bounded = Math.max(0, Math.min(rowCount * READING_FIELDS.length - 1, index));
  return { row: Math.floor(bounded / READING_FIELDS.length), field: READING_FIELDS[bounded % READING_FIELDS.length] };
}

export function advanceFocus(
  focused: FocusedCell,
  rowDelta: number,
  fieldDelta: number,
  rowCount: number = ROW_COUNT,
): FocusedCell {
  const index = focused.row * READING_FIELDS.length + fieldIndex(focused.field);
  return cellAt(index + rowDelta * READING_FIELDS.length + fieldDelta, rowCount);
}

/**
 * Parse the manual numpad entry. Returns the signed reading, or null when
 * the entry is blank or not a finite number (the form then shows
 * "Enter a valid temperature.").
 */
export function parseManualReading(raw: string, negative: boolean): number | null {
  const entered = raw.trim();
  if (!entered) return null;
  const reading = Number(entered) * (negative ? -1 : 1);
  return Number.isFinite(reading) ? reading : null;
}

/** Append a numpad digit; a second decimal point is ignored. */
export function appendDigit(current: string, digit: string): string {
  return digit === '.' && current.includes('.') ? current : current + digit;
}

/**
 * Seed the numpad display when a cell is focused: the absolute value text,
 * plus the sign toggle update (`negative` is null when the cell has no
 * value, leaving the toggle untouched).
 */
export function entrySeed(recorded: RecordedCell | undefined): { text: string; negative: boolean | null } {
  if (recorded?.state !== 'value') return { text: '', negative: null };
  return { text: String(Math.abs(recorded.value)), negative: recorded.value < 0 };
}

export interface ManualSaveResult {
  cells: LocalCells;
  nextFocus: FocusedCell;
  status: string;
}

/**
 * Manual Save & next rules, mirroring the voice save rules: temp advances
 * to product, product advances to the next row; with skip-product on, a
 * temp value also marks that row's product empty and moves straight to
 * the next row temp. On the last cell the focus stays put.
 */
export function applyManualReading(args: {
  cells: LocalCells;
  focused: FocusedCell;
  reading: number;
  skipProduct: boolean;
  recordedAt: string;
  rowCount?: number;
}): ManualSaveResult {
  const rowCount = args.rowCount ?? args.cells.length;
  const { focused, reading, skipProduct, recordedAt } = args;
  const change: CellChange = { state: 'value', value: reading, recordedAt };
  let cells = args.cells.map((row, rowIndex) => rowIndex === focused.row
    ? { ...row, [focused.field]: changedCell(row[focused.field], change) } : row);
  const lastIndex = rowCount * READING_FIELDS.length - 1;
  const index = focused.row * READING_FIELDS.length + fieldIndex(focused.field);

  if (skipProduct && focused.field === 'temp') {
    cells = cells.map((row, rowIndex) => rowIndex === focused.row
      ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt }) } : row);
    if (focused.row < rowCount - 1) {
      return {
        cells,
        nextFocus: { row: focused.row + 1, field: 'temp' },
        status: 'Temperature saved on this phone, product marked empty. Next row selected.',
      };
    }
    return {
      cells,
      nextFocus: { row: focused.row, field: 'product' },
      status: 'Temperature saved on this phone, product marked empty. All 50 rows are complete.',
    };
  }

  if (index < lastIndex) {
    return { cells, nextFocus: cellAt(index + 1, rowCount), status: 'Reading saved on this phone. Next cell selected.' };
  }
  return { cells, nextFocus: focused, status: 'Reading saved on this phone. All 50 rows are complete.' };
}

/** Mark-empty & next rules for a product cell (skip-product mode). */
export function applyProductEmpty(args: {
  cells: LocalCells;
  focused: FocusedCell;
  recordedAt: string;
  rowCount?: number;
}): ManualSaveResult {
  const rowCount = args.rowCount ?? args.cells.length;
  const { focused, recordedAt } = args;
  const cells = args.cells.map((row, rowIndex) => rowIndex === focused.row
    ? { ...row, product: changedCell(row.product, { state: 'empty', recordedAt }) } : row);
  if (focused.row < rowCount - 1) {
    return {
      cells,
      nextFocus: { row: focused.row + 1, field: 'temp' },
      status: 'Product saved on this phone. Next row selected.',
    };
  }
  return {
    cells,
    nextFocus: focused,
    status: 'Product saved on this phone. All 50 rows are complete.',
  };
}

/**
 * Clear-cell rules (#132): wipe the focused cell back to untouched (no
 * recorded entry — the "—" every untouched cell shows) on either field,
 * and keep focus on the cell so a replacement reading can be entered
 * right away. This is deliberately different from the recorded `empty`
 * state ("Empty" on a product cell = deliberately no product, via
 * Mark empty & next): a cleared cell uploads as simply not recorded at
 * Finish. The wiped entry, including its history, is discarded.
 */
export function applyCellClear(args: {
  cells: LocalCells;
  focused: FocusedCell;
  recordedAt: string;
  rowCount?: number;
}): ManualSaveResult {
  const { focused } = args;
  const cells = args.cells.map((row, rowIndex) => {
    if (rowIndex !== focused.row) return row;
    const cleared = { ...row };
    delete cleared[focused.field];
    return cleared;
  });
  return {
    cells,
    nextFocus: focused,
    status: 'Cell cleared. Enter a new reading or move to another cell.',
  };
}
