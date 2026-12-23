import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ExcelJS from 'exceljs';
import {
  buildDayGrids,
  clampPrintDayRange,
  formatDayGridCell,
  dayGridCellMarker,
  type DayGridDoor,
  type DayGridHour,
  type DayGridSessionInput,
} from './day-grid.js';
import { buildDayGridWorkbook, dayGridExcelFilename } from './day-grid-excel.js';
import { PrintDayGrids } from './DayGridPrint.js';
import { buildBackfillPayload } from './backfill.js';
import { localDayHourSlots } from './day-graph.js';
import type { LayoutVersion } from './layouts.js';
import {
  voidKeySet,
  type CellChange,
  type SessionCell,
  type SessionPayload,
} from './voiding.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY1 = '2026-12-07';
const DAY2 = '2026-12-08';

function cell(history: CellChange[]): SessionCell {
  const last = history[history.length - 1];
  if (!last) return { state: 'not-recorded', history: [] };
  return last.state === 'value'
    ? { state: 'value', value: last.value, history }
    : { state: 'empty', history };
}

function valueAt(value: number, recordedAt: string): CellChange {
  return { state: 'value', value, recordedAt };
}

function emptyAt(recordedAt: string): CellChange {
  return { state: 'empty', recordedAt };
}

// Days and labels are local (slots stay UTC-aligned instants), so tests
// must pick slots by local hour rather than assuming UTC == local.
function slotAt(day: string, localHour: number): string {
  const slot = localDayHourSlots(day).find(entry => new Date(entry).getHours() === localHour);
  if (!slot) throw new Error(`No local hour ${localHour} slot on ${day}`);
  return slot;
}

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

function hourAt(door: DayGridDoor, slot: string): DayGridHour {
  const hour = door.hours.find(entry => entry.hourSlot === slot);
  if (!hour) throw new Error(`Hour ${slot} not in door grid`);
  return hour;
}

type RowSpec = { number: number; temp: CellChange[]; product: CellChange[] };

function session(
  sessionId: string,
  hourSlot: string,
  rows: RowSpec[],
  voids?: ReadonlySet<string>,
  payload?: SessionPayload,
): DayGridSessionInput {
  return {
    sessionId,
    hourSlot,
    payload: payload ?? {
      version: 1,
      hourSlot,
      rows: rows.map(row => ({ number: row.number, temp: cell(row.temp), product: cell(row.product) })),
    },
    voids,
  };
}

const layoutV1: LayoutVersion = {
  version: 1,
  layoutVersion: 1,
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  housings: [
    { housingId: 'h-freezer', label: 'Freezer' },
    { housingId: 'h-cooler', label: 'Cooler' },
  ],
  doors: [
    { doorId: 'door-a', label: 'Door A', housingId: 'h-freezer' },
    { doorId: 'door-b', label: 'Door B', housingId: 'h-freezer' },
    { doorId: 'door-c', label: 'Door C', housingId: 'h-cooler' },
  ],
  rowToDoor: [
    { row: 1, doorId: 'door-a' },
    { row: 2, doorId: 'door-b' },
    { row: 3, doorId: 'door-c' },
  ],
};

// v2 renumbers Door A from row 1 to row 2 (Door B retires to row 1).
const layoutV2: LayoutVersion = {
  version: 1,
  layoutVersion: 2,
  effectiveFrom: '2026-12-08T00:00:00.000Z',
  housings: [
    { housingId: 'h-freezer', label: 'Freezer' },
    { housingId: 'h-cooler', label: 'Cooler' },
  ],
  doors: [
    { doorId: 'door-a', label: 'Door A', housingId: 'h-freezer' },
    { doorId: 'door-b', label: 'Door B', housingId: 'h-freezer' },
    { doorId: 'door-c', label: 'Door C', housingId: 'h-cooler' },
  ],
  rowToDoor: [
    { row: 2, doorId: 'door-a' },
    { row: 1, doorId: 'door-b' },
    { row: 3, doorId: 'door-c' },
  ],
};

function doorOf(grid: ReturnType<typeof buildDayGrids>[number], doorLabel: string) {
  for (const section of grid.sections) {
    const door = section.doors.find(entry => entry.doorLabel === doorLabel);
    if (door) return { section, door };
  }
  throw new Error(`Door ${doorLabel} not in grid for ${grid.day}`);
}

test('grid groups doors by housing in layout order with unit|prod per hour', () => {
  const noon = slotAt(DAY1, 12);
  const grids = buildDayGrids([
    session('s1', noon, [
      { number: 1, temp: [valueAt(-16.4, plusMinutes(noon, 5))], product: [emptyAt(plusMinutes(noon, 6))] },
      { number: 3, temp: [valueAt(3.5, plusMinutes(noon, 7))], product: [valueAt(4.5, plusMinutes(noon, 8))] },
    ]),
  ], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });

  assert.equal(grids.length, 1);
  assert.equal(grids[0].layoutVersion, 1);
  assert.deepEqual(grids[0].sections.map(s => s.housingLabel), ['Freezer', 'Cooler']);
  assert.deepEqual(grids[0].sections[0].doors.map(d => d.doorLabel), ['Door A', 'Door B']);

  const hour12 = hourAt(doorOf(grids[0], 'Door A').door, noon);
  assert.equal(hour12.label, '12:00');
  assert.equal(hour12.temp.kind, 'value');
  assert.equal(hour12.temp.value, -16.4);
  assert.equal(hour12.product.kind, 'empty');
  assert.equal(formatDayGridCell(hour12.product), 'E');

  const cooler = doorOf(grids[0], 'Door C');
  assert.equal(cooler.section.housingLabel, 'Cooler');
  assert.equal(hourAt(cooler.door, noon).product.value, 4.5);
  // A missed hour is missing for both sub-columns.
  const hour13 = hourAt(cooler.door, slotAt(DAY1, 13));
  assert.equal(hour13.temp.kind, 'missing');
  assert.equal(formatDayGridCell(hour13.temp), '—');
});

test('layout-effective resolution renumbers doors per date', () => {
  const noon1 = slotAt(DAY1, 12);
  const noon2 = slotAt(DAY2, 12);
  const grids = buildDayGrids([
    session('day1', noon1, [
      { number: 1, temp: [valueAt(-10, plusMinutes(noon1, 5))], product: [] },
    ]),
    session('day2', noon2, [
      { number: 2, temp: [valueAt(-20, plusMinutes(noon2, 5))], product: [] },
      { number: 1, temp: [valueAt(-99, plusMinutes(noon2, 6))], product: [] },
    ]),
  ], [layoutV1, layoutV2], { fromDay: DAY1, toDay: DAY2 }, { nowMs: NOW });

  assert.deepEqual(grids.map(g => g.day), [DAY1, DAY2]);
  assert.deepEqual(grids.map(g => g.layoutVersion), [1, 2]);
  // Day 1: Door A is row 1. Day 2: Door A moved to row 2, Door B to row 1.
  assert.equal(hourAt(doorOf(grids[0], 'Door A').door, noon1).temp.value, -10);
  assert.equal(hourAt(doorOf(grids[1], 'Door A').door, noon2).temp.value, -20);
  assert.equal(hourAt(doorOf(grids[1], 'Door B').door, noon2).temp.value, -99);
});

test('latest-per-cell merge mirrors hourly view independently for unit and prod', () => {
  const slot = slotAt(DAY1, 12);
  const recorderA = session('recorder-a', slot, [{
    number: 1,
    temp: [valueAt(-16.4, plusMinutes(slot, 10))],
    product: [emptyAt(plusMinutes(slot, 11))],
  }]);
  const recorderB = session('recorder-b', slot, [{
    number: 1,
    temp: [valueAt(-15, plusMinutes(slot, 50))],
    product: [valueAt(-15.5, plusMinutes(slot, 9))],
  }]);
  const [grid] = buildDayGrids([recorderB, recorderA], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });
  const hour = hourAt(doorOf(grid, 'Door A').door, slot);
  assert.equal(hour.temp.value, -15);
  assert.equal(hour.temp.sessionId, 'recorder-b');
  assert.equal(hour.product.kind, 'empty');
  assert.equal(hour.product.sessionId, 'recorder-a');
});

test('voided winning cells keep a distinct marker; missing and empty differ', () => {
  const slot = slotAt(DAY1, 12);
  const voids = voidKeySet([{ row: 1, field: 'temp' }, { row: 1, field: 'product' }]);
  const [grid] = buildDayGrids([
    session('s1', slot, [{
      number: 1,
      temp: [valueAt(-16, plusMinutes(slot, 5))],
      product: [emptyAt(plusMinutes(slot, 6))],
    }], voids),
  ], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });
  const hour = hourAt(doorOf(grid, 'Door A').door, slot);
  assert.equal(dayGridCellMarker(hour.temp), 'voided');
  assert.equal(formatDayGridCell(hour.temp), '-16†');
  assert.equal(dayGridCellMarker(hour.product), 'voided');
  assert.equal(formatDayGridCell(hour.product), 'E†');
  assert.equal(dayGridCellMarker(hourAt(doorOf(grid, 'Door B').door, slot).temp), 'missing');
});

test('backfills print as ordinary readings and never beat in-hour recordings', () => {
  const slot = slotAt(DAY1, 12);
  const backfillPayload = buildBackfillPayload({
    hourSlot: slot,
    rows: Array.from({ length: 50 }, (_, index) => index === 0
      ? { temp: { kind: 'value' as const, value: 99 }, product: { kind: 'empty' as const } }
      : { temp: { kind: 'not-recorded' as const }, product: { kind: 'not-recorded' as const } }),
    enteredByManagerUid: 'manager-1',
    entryTime: '2026-12-09T09:00:00.000Z',
    note: 'paper sheet 7',
  });
  const backfill = session('s-bf', slot, [], undefined, backfillPayload);
  const normal = session('normal', slot, [{
    number: 1,
    temp: [valueAt(5, plusMinutes(slot, 10))],
    product: [valueAt(6, plusMinutes(slot, 10))],
  }]);

  const [contested] = buildDayGrids([backfill, normal], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });
  const contestedHour = hourAt(doorOf(contested, 'Door A').door, slot);
  assert.equal(contestedHour.temp.value, 5);
  assert.equal(contestedHour.product.value, 6);

  const [alone] = buildDayGrids([backfill], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });
  const aloneHour = doorOf(alone, 'Door A').door.hours[12];
  assert.equal(aloneHour.temp.value, 99);
  assert.equal(aloneHour.product.kind, 'empty');
  const rendered = JSON.stringify(alone);
  assert.ok(!rendered.includes('manager-1'));
  assert.ok(!rendered.includes('paper sheet 7'));
  assert.ok(!rendered.includes('backfill'));
});

test('without any layout, rows fall back to recorder row numbers', () => {
  const slot = slotAt(DAY1, 1);
  const [grid] = buildDayGrids([
    session('s1', slot, [
      { number: 2, temp: [valueAt(2, plusMinutes(slot, 5))], product: [] },
      { number: 1, temp: [valueAt(1, plusMinutes(slot, 5))], product: [] },
    ]),
  ], [], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });
  assert.equal(grid.layoutVersion, null);
  assert.deepEqual(grid.sections[0].doors.map(d => d.doorLabel), ['1', '2']);
  assert.equal(grid.sections[0].housingLabel, null);
});

test('range clamp caps at 7 days and drops days outside retention or in the future', () => {
  const capped = clampPrintDayRange('2026-12-01', '2026-12-10', NOW);
  assert.equal(capped.days.length, 7);
  assert.equal(capped.days[0], '2026-12-01');
  assert.equal(capped.days[6], '2026-12-07');
  assert.equal(capped.clamped, true);

  const old = clampPrintDayRange('2026-09-01', '2026-09-03', NOW);
  assert.deepEqual(old.days, []);
  assert.equal(old.clamped, true);

  const future = clampPrintDayRange('2026-12-20', '2026-12-22', NOW);
  assert.deepEqual(future.days, ['2026-12-20']);

  assert.deepEqual(clampPrintDayRange('2026-12-10', '2026-12-01', NOW).days, []);
  assert.deepEqual(clampPrintDayRange('junk', DAY1, NOW).days, []);

  const exact = clampPrintDayRange(DAY1, DAY1, NOW);
  assert.deepEqual(exact.days, [DAY1]);
  assert.equal(exact.clamped, false);

  assert.equal(buildDayGrids([], [], { fromDay: '2026-12-01', toDay: '2026-12-10' }, { nowMs: NOW }).length, 7);
});

test('Excel workbook has one formatted sheet per day with merged headers and blank initials row', async () => {
  const noon = slotAt(DAY1, 12);
  const grids = buildDayGrids([
    session('s1', noon, [{
      number: 1,
      temp: [valueAt(-16.4, plusMinutes(noon, 5))],
      product: [emptyAt(plusMinutes(noon, 6))],
    }]),
  ], [layoutV1], { fromDay: DAY1, toDay: DAY2 }, { nowMs: NOW });

  const bytes = await buildDayGridWorkbook(grids);
  const workbook = new ExcelJS.Workbook();
  await (workbook.xlsx.load as (data: unknown) => Promise<unknown>)(Buffer.from(bytes));

  assert.deepEqual(workbook.worksheets.map(ws => ws.name), [DAY1, DAY2]);
  const sheet = workbook.getWorksheet(DAY1) as ExcelJS.Worksheet;
  assert.equal(sheet.pageSetup.orientation, 'landscape');
  assert.equal(sheet.pageSetup.paperSize, 1); // Letter
  assert.equal(sheet.pageSetup.fitToPage, true);
  assert.equal(sheet.pageSetup.fitToWidth, 1);
  assert.equal(sheet.pageSetup.fitToHeight, 1);

  const merges = (sheet.model.merges ?? []) as string[];
  assert.ok(merges.includes('C3:D3'), `hour header merge missing: ${merges.join(',')}`);
  assert.ok(merges.includes('AA3:AB3'));
  assert.ok(merges.includes('A5:A6'), 'housing label should span its section rows');
  assert.ok(merges.includes('C8:D8'), 'initials cells merge over unit|prod');

  assert.equal(sheet.getCell('C3').value, '00:00');
  assert.equal(sheet.getCell('C4').value, 'unit');
  assert.equal(sheet.getCell('D4').value, 'prod');
  assert.equal(sheet.getCell('AA4').value, 'unit');

  // Vertical (rotated) housing label spanning the Freezer section.
  assert.equal(sheet.getCell('A5').value, 'Freezer');
  assert.equal(sheet.getCell('A5').alignment?.textRotation, 90);
  assert.equal(sheet.getCell('A7').value, 'Cooler');

  // Door A is sheet row 5; hour 12 unit is AA, prod is AB.
  assert.equal(sheet.getCell('B5').value, 'Door A');
  assert.equal(sheet.getCell('AA5').value, -16.4);
  assert.equal(sheet.getCell('AB5').value, 'E');
  assert.equal(sheet.getCell('AA6').value, '—');

  // Initials row: label only, every hour cell blank.
  assert.equal(sheet.getCell('B8').value, 'Initials');
  assert.equal(sheet.getCell('C8').value, null);
  assert.equal(sheet.getCell('AA8').value, null);

  assert.equal(dayGridExcelFilename(DAY1, DAY1), 'templog-readings-2026-12-07.xlsx');
  assert.equal(dayGridExcelFilename(DAY1, DAY2), 'templog-readings-2026-12-07-to-2026-12-08.xlsx');
});

test('print markup renders one day section with housing bands, unit|prod headers and initials row', () => {
  const noon = slotAt(DAY1, 12);
  const grids = buildDayGrids([
    session('s1', noon, [{
      number: 1,
      temp: [valueAt(-16.4, plusMinutes(noon, 5))],
      product: [emptyAt(plusMinutes(noon, 6))],
    }]),
  ], [layoutV1], { fromDay: DAY1, toDay: DAY1 }, { nowMs: NOW });

  const html = renderToStaticMarkup(React.createElement(PrintDayGrids, { grids }));
  assert.ok(html.includes('print-day-grids'));
  assert.ok(html.includes('data-day="2026-12-07"'));
  assert.ok(html.includes('Freezer'));
  assert.ok(html.includes('print-housing-label'));
  assert.ok(html.includes('rowSpan="2"') || html.includes('rowspan="2"'));
  assert.ok(html.includes('>unit<'));
  assert.ok(html.includes('>prod<'));
  assert.ok(html.includes('12:00'));
  assert.ok(html.includes('-16.4'));
  assert.ok(html.includes('print-initials-row'));
  assert.ok(html.includes('Initials'));
  assert.ok(html.includes('† = voided'), 'legend explains markers');
});

