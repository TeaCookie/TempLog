import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCsvExport,
  buildExportReadings,
  buildJsonExport,
  buildJsonExportObject,
  downloadExport,
  exportFilename,
  readingsToCsv,
  type ExportSessionInput,
} from './data-export.js';
import type { SessionCell, SessionPayload } from './voiding.js';

const T1 = '2026-12-07T12:00:00.000Z';
const T2 = '2026-12-07T12:05:00.000Z';
const SLOT = '2026-12-07T12:00:00.000Z';

function valueCell(value: number, recordedAt: string, earlier: SessionCell['history'] = []): SessionCell {
  return { state: 'value', value, history: [...earlier, { state: 'value', value, recordedAt }] };
}

function emptyCell(recordedAt: string): SessionCell {
  return { state: 'empty', history: [{ state: 'empty', recordedAt }] };
}

function notRecordedCell(): SessionCell {
  return { state: 'not-recorded', history: [] };
}

type RowOverride = { temp?: SessionCell; product?: SessionCell };

function makePayload(overrides: Record<number, RowOverride> = {}, hourSlot = SLOT): SessionPayload {
  const rows = Array.from({ length: 50 }, (_, index) => {
    const row = overrides[index + 1] ?? {};
    return {
      number: index + 1,
      temp: row.temp ?? notRecordedCell(),
      product: row.product ?? notRecordedCell(),
    };
  });
  return { version: 1, hourSlot, rows };
}

function sessionInput(overrides: Record<number, RowOverride> = {}, extra: Partial<ExportSessionInput> = {}): ExportSessionInput {
  return { sessionId: 'session-1', payload: makePayload(overrides), ...extra };
}

test('export includes values, times and rows', () => {
  const input = sessionInput({
    1: { temp: valueCell(-16.4, T1), product: emptyCell(T2) },
    2: { temp: valueCell(4, T2) },
  });
  const readings = buildExportReadings([input]);
  const temp1 = readings.find(r => r.row === 1 && r.field === 'temp');
  assert.equal(temp1?.value, -16.4);
  assert.equal(temp1?.recordedAt, T1);
  assert.equal(temp1?.hourSlot, SLOT);
  assert.equal(temp1?.sessionId, 'session-1');
  assert.equal(temp1?.counted, true);

  const product1 = readings.find(r => r.row === 1 && r.field === 'product');
  assert.equal(product1?.state, 'empty');
  assert.equal(product1?.value, null);
  assert.equal(product1?.recordedAt, T2);
  assert.equal(product1?.counted, false);

  const csv = buildCsvExport([input]);
  assert.match(csv, /^hourSlot,sessionId,row,field,state,value,recordedAt,voided,counted,isCurrent\r\n/);
  assert.ok(csv.includes(`-16.4,${T1},false,true,true`));
  assert.ok(csv.includes(`${SLOT},session-1,2,temp,value,4,${T2},false,true,true`));
});

test('readings are row-number based with no door label fields (#168)', () => {
  const input = sessionInput({
    1: { temp: valueCell(1, T1) },
    2: { temp: valueCell(2, T1) },
  });
  const readings = buildExportReadings([input]);
  const row1 = readings.find(r => r.row === 1 && r.field === 'temp');
  assert.equal(row1?.value, 1);
  assert.equal('doorId' in row1!, false);
  assert.equal('doorId' in buildJsonExportObject([input], { exportedAt: T1 }).sessions[0].rows[0], false);
});

test('voided readings stay in the export flagged and uncounted; restored readings count', () => {
  const voidedInput = sessionInput(
    { 1: { temp: valueCell(-16.4, T1) } },
    { voids: [{ row: 1, field: 'temp' }] },
  );
  const voided = buildExportReadings([voidedInput]).find(r => r.row === 1 && r.field === 'temp');
  assert.equal(voided?.value, -16.4);
  assert.equal(voided?.voided, true);
  assert.equal(voided?.counted, false);

  const restoredInput = sessionInput(
    { 1: { temp: valueCell(-16.4, T1) } },
    { voids: new Set(['1:temp']) },
  );
  const stillVoided = buildExportReadings([restoredInput]).find(r => r.row === 1 && r.field === 'temp');
  assert.equal(stillVoided?.counted, false);

  const restored = buildExportReadings([sessionInput({ 1: { temp: valueCell(-16.4, T1) } })])
    .find(r => r.row === 1 && r.field === 'temp');
  assert.equal(restored?.voided, false);
  assert.equal(restored?.counted, true);
});

test('every history change exports with its own time; only the current one counts', () => {
  const cell = valueCell(11, T2, [{ state: 'value', value: 10, recordedAt: T1 }]);
  const readings = buildExportReadings([sessionInput({ 1: { temp: cell } })])
    .filter(r => r.row === 1 && r.field === 'temp');
  assert.equal(readings.length, 2);
  assert.deepEqual(readings.map(r => [r.value, r.recordedAt, r.isCurrent, r.counted, r.historyIndex]), [
    [10, T1, false, false, 0],
    [11, T2, true, true, 1],
  ]);

  const json = buildJsonExportObject([sessionInput({ 1: { temp: cell } })], { exportedAt: T1 });
  const exportedCell = json.sessions[0].rows[0].temp;
  assert.equal(exportedCell.value, 11);
  assert.equal(exportedCell.recordedAt, T2);
  assert.equal(exportedCell.counted, true);
  assert.deepEqual(exportedCell.history, [
    { state: 'value', value: 10, recordedAt: T1 },
    { state: 'value', value: 11, recordedAt: T2 },
  ]);
});

test('not-recorded cells export explicitly unless excluded', () => {
  const input = sessionInput({ 1: { temp: valueCell(5, T1) } });
  const withMissing = buildExportReadings([input]).filter(r => r.row === 2 && r.field === 'temp');
  assert.equal(withMissing.length, 1);
  assert.equal(withMissing[0].state, 'not-recorded');
  assert.equal(withMissing[0].value, null);
  assert.equal(withMissing[0].recordedAt, '');
  assert.equal(withMissing[0].historyIndex, -1);

  const slim = buildExportReadings([input], { includeNotRecorded: false });
  assert.equal(slim.length, 1);
  assert.equal(slim[0].row, 1);
});

test('readings sort by hour slot, row and time regardless of input order', () => {
  const later = { sessionId: 'b', payload: makePayload({ 1: { temp: valueCell(2, T2) } }, '2026-12-07T13:00:00.000Z') };
  const earlier = { sessionId: 'a', payload: makePayload({ 1: { temp: valueCell(1, T1) } }, SLOT) };
  const readings = buildExportReadings([later, earlier], { includeNotRecorded: false });
  assert.deepEqual(readings.map(r => r.sessionId), ['a', 'b']);
});

test('CSV escapes session IDs containing commas and quotes', () => {
  const input = sessionInput({ 1: { temp: valueCell(5, T1) } }, { sessionId: 'sess,"x"' });
  const csv = buildCsvExport([input], { includeNotRecorded: false });
  const line = csv.split('\r\n').find(l => l.includes('temp,value'));
  assert.ok(line?.includes('"sess,""x"""'));
  assert.equal(readingsToCsv([]), 'hourSlot,sessionId,row,field,state,value,recordedAt,voided,counted,isCurrent\r\n');
});

test('JSON export carries sessions, rows, values and times', () => {
  const input = sessionInput({ 1: { temp: valueCell(-3.5, T1), product: emptyCell(T2) } });
  const text = buildJsonExport([input], { exportedAt: T2 });
  const parsed = JSON.parse(text) as ReturnType<typeof buildJsonExportObject>;
  assert.equal(parsed.version, 1);
  assert.equal(parsed.format, 'templog-export');
  assert.equal(parsed.exportedAt, T2);
  assert.equal(parsed.sessions[0].hourSlot, SLOT);
  assert.equal(parsed.sessions[0].rows[0].number, 1);
  assert.equal(parsed.sessions[0].rows[0].temp.value, -3.5);
  assert.equal(parsed.sessions[0].rows[0].temp.recordedAt, T1);
  assert.equal(parsed.sessions[0].rows[0].product.state, 'empty');
  assert.equal(parsed.readings.find(r => r.row === 1 && r.field === 'temp')?.value, -3.5);
});

test('empty export is a header-only CSV and empty JSON sessions', () => {
  assert.deepEqual(buildExportReadings([]), []);
  const json = buildJsonExportObject([], { exportedAt: T1 });
  assert.deepEqual(json.sessions, []);
  assert.deepEqual(json.readings, []);
});

test('filenames are date-stamped and downloads refuse outside a browser', () => {
  assert.equal(exportFilename('csv', T1), 'templog-export-2026-12-07.csv');
  assert.equal(exportFilename('json', 'not-a-date'), 'templog-export.json');
  assert.throws(() => downloadExport('x', 'x.csv'), /only available in the browser/);
});
