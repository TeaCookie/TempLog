// Excel workbook for the day grids (issue #146): one sheet per day
// mirroring the print grid. Generation is client-side only from the
// already-decrypted day grids — no server endpoint, no plaintext upload.
// Backfill provenance is never written; backfilled sessions appear as
// ordinary readings.

import ExcelJS from 'exceljs';
import {
  DAY_GRID_LEGEND,
  INITIALS_ROW_LABEL,
  PROD_SUBCOLUMN_LABEL,
  UNIT_SUBCOLUMN_LABEL,
  dayGridHourLabel,
  formatDayGridCell,
  type DayGridDay,
  type DayGridCell,
} from './day-grid.js';

const HOUSING_COLUMN = 1;
const DOOR_COLUMN = 2;
const FIRST_HOUR_COLUMN = 3;

function columnLetter(column: number): string {
  let value = column;
  let letters = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function cellValue(cell: DayGridCell): number | string {
  if (cell.kind === 'value' && !cell.voided) return cell.value as number;
  return formatDayGridCell(cell);
}

const thinBorder = {
  top: { style: 'thin' as const, color: { argb: 'FFD3DDE6' } },
  left: { style: 'thin' as const, color: { argb: 'FFD3DDE6' } },
  bottom: { style: 'thin' as const, color: { argb: 'FFD3DDE6' } },
  right: { style: 'thin' as const, color: { argb: 'FFD3DDE6' } },
};
const sectionEndBorder = {
  ...thinBorder,
  bottom: { style: 'medium' as const, color: { argb: 'FF153D4B' } },
};
const HOUSING_FILL = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE4F1F4' } };

function applyBorders(sheet: ExcelJS.Worksheet, row: number, fromColumn: number, toColumn: number, border: Partial<ExcelJS.Borders>) {
  for (let column = fromColumn; column <= toColumn; column += 1) {
    sheet.getCell(row, column).border = border;
  }
}

function buildSheet(workbook: ExcelJS.Workbook, grid: DayGridDay): void {
  const sheet = workbook.addWorksheet(grid.day);
  const hourCount = grid.hourSlots.length;
  const lastColumn = FIRST_HOUR_COLUMN + hourCount * 2 - 1;
  const lastLetter = columnLetter(lastColumn);

  sheet.getColumn(HOUSING_COLUMN).width = 5;
  sheet.getColumn(DOOR_COLUMN).width = 16;
  for (let column = FIRST_HOUR_COLUMN; column <= lastColumn; column += 1) {
    sheet.getColumn(column).width = 6;
  }

  // Title and legend rows.
  sheet.mergeCells(1, HOUSING_COLUMN, 1, lastColumn);
  const title = sheet.getCell(1, HOUSING_COLUMN);
  title.value = `TempLog readings — ${grid.day}`;
  title.font = { bold: true, size: 14 };
  sheet.mergeCells(2, HOUSING_COLUMN, 2, lastColumn);
  const legend = sheet.getCell(2, HOUSING_COLUMN);
  legend.value = DAY_GRID_LEGEND;
  legend.font = { italic: true, size: 9, color: { argb: 'FF4D5F76' } };

  // Header rows: hour merged over unit|prod, subheads below.
  sheet.getCell(3, HOUSING_COLUMN).value = 'Housing';
  sheet.getCell(3, DOOR_COLUMN).value = 'Door';
  sheet.mergeCells(3, HOUSING_COLUMN, 4, HOUSING_COLUMN);
  sheet.mergeCells(3, DOOR_COLUMN, 4, DOOR_COLUMN);
  for (let index = 0; index < hourCount; index += 1) {
    const start = FIRST_HOUR_COLUMN + index * 2;
    sheet.mergeCells(3, start, 3, start + 1);
    sheet.getCell(3, start).value = dayGridHourLabel(grid.hourSlots[index]);
    sheet.getCell(4, start).value = UNIT_SUBCOLUMN_LABEL;
    sheet.getCell(4, start + 1).value = PROD_SUBCOLUMN_LABEL;
  }
  for (const headerRow of [3, 4]) {
    applyBorders(sheet, headerRow, HOUSING_COLUMN, lastColumn, thinBorder);
    for (let column = HOUSING_COLUMN; column <= lastColumn; column += 1) {
      const cell = sheet.getCell(headerRow, column);
      cell.font = { bold: true, size: 9 };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = HOUSING_FILL;
    }
  }
  sheet.getRow(3).height = 18;
  sheet.getRow(4).height = 15;

  let row = 5;
  for (const section of grid.sections) {
    const sectionStartRow = row;
    for (const door of section.doors) {
      sheet.getCell(row, DOOR_COLUMN).value = door.doorLabel;
      sheet.getCell(row, DOOR_COLUMN).alignment = { horizontal: 'left', vertical: 'middle' };
      door.hours.forEach((hour, index) => {
        const start = FIRST_HOUR_COLUMN + index * 2;
        const unitCell = sheet.getCell(row, start);
        const prodCell = sheet.getCell(row, start + 1);
        unitCell.value = cellValue(hour.temp);
        prodCell.value = cellValue(hour.product);
        for (const [cell, gridCell] of [[unitCell, hour.temp], [prodCell, hour.product]] as const) {
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.font = {
            size: 10,
            ...(gridCell.voided ? { strike: true, color: { argb: 'FFB42318' } } : {}),
          };
        }
      });
      row += 1;
    }
    const sectionEndRow = row - 1;
    if (section.doors.length > 0) {
      if (section.doors.length > 1) {
        sheet.mergeCells(sectionStartRow, HOUSING_COLUMN, sectionEndRow, HOUSING_COLUMN);
      }
      const housingCell = sheet.getCell(sectionStartRow, HOUSING_COLUMN);
      housingCell.value = section.housingLabel ?? 'Unassigned';
      housingCell.alignment = { textRotation: 90, horizontal: 'center', vertical: 'middle' };
      housingCell.font = { bold: true, size: 10 };
      housingCell.fill = HOUSING_FILL;
      for (let r = sectionStartRow; r <= sectionEndRow; r += 1) {
        applyBorders(sheet, r, HOUSING_COLUMN, lastColumn, r === sectionEndRow ? sectionEndBorder : thinBorder);
      }
    }
  }

  // Blank initials row: merged over unit|prod per hour, never auto-filled.
  const initialsRow = row;
  sheet.getCell(initialsRow, DOOR_COLUMN).value = INITIALS_ROW_LABEL;
  sheet.getCell(initialsRow, DOOR_COLUMN).font = { bold: true, size: 10 };
  for (let index = 0; index < hourCount; index += 1) {
    const start = FIRST_HOUR_COLUMN + index * 2;
    sheet.mergeCells(initialsRow, start, initialsRow, start + 1);
  }
  applyBorders(sheet, initialsRow, HOUSING_COLUMN, lastColumn, thinBorder);
  sheet.getRow(initialsRow).height = 30;

  (sheet.pageSetup as { paperSize: number }).paperSize = 1; // Letter
  sheet.pageSetup.orientation = 'landscape';
  sheet.pageSetup.fitToPage = true;
  sheet.pageSetup.fitToWidth = 1;
  sheet.pageSetup.fitToHeight = 1;
  sheet.pageSetup.printArea = `A1:${lastLetter}${initialsRow}`;
  sheet.pageSetup.printTitlesRow = '3:4';
  sheet.views = [{ state: 'frozen', xSplit: FIRST_HOUR_COLUMN - 1, ySplit: 4 }];
}

/** Build the `.xlsx` bytes for the day grids, one sheet per day. */
export async function buildDayGridWorkbook(grids: readonly DayGridDay[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'TempLog';
  for (const grid of grids) buildSheet(workbook, grid);
  const buffer = await workbook.xlsx.writeBuffer();
  return new Uint8Array(buffer as ArrayBuffer);
}

/** Date-stamped workbook name, e.g. `templog-readings-2026-12-07.xlsx`. */
export function dayGridExcelFilename(fromDay: string, toDay: string): string {
  return fromDay === toDay
    ? `templog-readings-${fromDay}.xlsx`
    : `templog-readings-${fromDay}-to-${toDay}.xlsx`;
}

/**
 * Build and download the workbook on this device. Browser-only; the
 * workbook is created in memory from decrypted day grids and nothing is
 * uploaded anywhere.
 */
export async function downloadDayGridExcel(grids: readonly DayGridDay[]): Promise<void> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('Excel download is only available in the browser.');
  }
  if (grids.length === 0) throw new Error('No day grids to export.');
  const bytes = await buildDayGridWorkbook(grids);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = dayGridExcelFilename(grids[0].day, grids[grids.length - 1].day);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

