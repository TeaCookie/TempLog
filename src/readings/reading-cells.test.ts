import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceFocus,
  appendDigit,
  applyCellClear,
  applyManualReading,
  applyProductEmpty,
  cellAt,
  cellsHaveEntries,
  changedCell,
  emptyCells,
  entrySeed,
  parseManualReading,
  ROW_COUNT,
} from './reading-cells.js';
import type { LocalCells } from './local-session-store.js';

const at = '2026-01-01T00:00:00.000Z';

test('parseManualReading applies the negative toggle and rejects invalid input', () => {
  assert.equal(parseManualReading('16.4', true), -16.4);
  assert.equal(parseManualReading('16.4', false), 16.4);
  assert.equal(parseManualReading(' 4 ', true), -4);
  assert.equal(parseManualReading('', true), null);
  assert.equal(parseManualReading('   ', false), null);
  assert.equal(parseManualReading('abc', true), null);
  assert.equal(parseManualReading('1e999', false), null);
});

test('appendDigit appends digits but ignores a second decimal point', () => {
  assert.equal(appendDigit('', '1'), '1');
  assert.equal(appendDigit('16', '4'), '164');
  assert.equal(appendDigit('16', '.'), '16.');
  assert.equal(appendDigit('16.4', '.'), '16.4');
  assert.equal(appendDigit('16.4', '5'), '16.45');
});

test('emptyCells builds 50 independent rows and cellsHaveEntries detects records', () => {
  const cells = emptyCells();
  assert.equal(cells.length, ROW_COUNT);
  assert.equal(new Set(cells).size, ROW_COUNT);
  assert.equal(cellsHaveEntries(cells), false);
  const filled = changedCell(undefined, { state: 'value', value: -1, recordedAt: at });
  const withEntry: LocalCells = cells.map((row, i) => i === 0 ? { temp: filled } : row);
  assert.equal(cellsHaveEntries(withEntry), true);
});

test('changedCell appends history and empty state drops the value', () => {
  const first = changedCell(undefined, { state: 'value', value: -16.4, recordedAt: at });
  const second = changedCell(first, { state: 'empty', recordedAt: at });
  assert.equal(second.state, 'empty');
  assert.equal(second.history.length, 2);
  assert.deepEqual(second.history[0], { state: 'value', value: -16.4, recordedAt: at });
});

test('cellAt bounds indexes and advanceFocus moves between cells', () => {
  assert.deepEqual(cellAt(0), { row: 0, field: 'temp' });
  assert.deepEqual(cellAt(1), { row: 0, field: 'product' });
  assert.deepEqual(cellAt(2), { row: 1, field: 'temp' });
  assert.deepEqual(cellAt(-5), { row: 0, field: 'temp' });
  assert.deepEqual(cellAt(10_000), { row: ROW_COUNT - 1, field: 'product' });
  assert.deepEqual(advanceFocus({ row: 0, field: 'temp' }, 0, 1), { row: 0, field: 'product' });
  assert.deepEqual(advanceFocus({ row: 0, field: 'product' }, 1, 0), { row: 1, field: 'product' });
  assert.deepEqual(advanceFocus({ row: 0, field: 'temp' }, -1, 0), { row: 0, field: 'temp' });
});

test('entrySeed exposes absolute text and sign only for recorded values', () => {
  assert.deepEqual(entrySeed({ state: 'value', value: -15.4, history: [] }), { text: '15.4', negative: true });
  assert.deepEqual(entrySeed({ state: 'value', value: 3, history: [] }), { text: '3', negative: false });
  assert.deepEqual(entrySeed({ state: 'empty', history: [] }), { text: '', negative: null });
  assert.deepEqual(entrySeed(undefined), { text: '', negative: null });
});

test('manual save advances temp to product to next row with the legacy statuses', () => {
  const first = applyManualReading({ cells: emptyCells(), focused: { row: 0, field: 'temp' }, reading: -16.4, skipProduct: false, recordedAt: at });
  assert.equal(first.cells[0].temp?.state, 'value');
  assert.deepEqual(first.nextFocus, { row: 0, field: 'product' });
  assert.equal(first.status, 'Reading saved on this phone. Next cell selected.');

  const second = applyManualReading({ cells: first.cells, focused: first.nextFocus, reading: -5, skipProduct: false, recordedAt: at });
  assert.equal(second.cells[0].product?.state, 'value');
  assert.deepEqual(second.nextFocus, { row: 1, field: 'temp' });
});

test('manual save with skip-product marks product empty and jumps to next row temp', () => {
  const result = applyManualReading({ cells: emptyCells(), focused: { row: 0, field: 'temp' }, reading: -16.4, skipProduct: true, recordedAt: at });
  assert.equal(result.cells[0].temp?.state, 'value');
  assert.equal(result.cells[0].product?.state, 'empty');
  assert.deepEqual(result.nextFocus, { row: 1, field: 'temp' });
  assert.equal(result.status, 'Temperature saved on this phone, product marked empty. Next row selected.');
});

test('manual save on the last cell stays put and reports completion', () => {
  const normal = applyManualReading({ cells: emptyCells(2), focused: { row: 1, field: 'product' }, reading: 4, skipProduct: false, recordedAt: at, rowCount: 2 });
  assert.deepEqual(normal.nextFocus, { row: 1, field: 'product' });
  assert.equal(normal.status, 'Reading saved on this phone. All 50 rows are complete.');

  const skipped = applyManualReading({ cells: emptyCells(2), focused: { row: 1, field: 'temp' }, reading: 4, skipProduct: true, recordedAt: at, rowCount: 2 });
  assert.equal(skipped.cells[1].product?.state, 'empty');
  assert.deepEqual(skipped.nextFocus, { row: 1, field: 'product' });
  assert.equal(skipped.status, 'Temperature saved on this phone, product marked empty. All 50 rows are complete.');
});

test('manual save overwriting a cell appends to its history', () => {
  const first = applyManualReading({ cells: emptyCells(), focused: { row: 2, field: 'temp' }, reading: -1.5, skipProduct: false, recordedAt: at });
  const second = applyManualReading({ cells: first.cells, focused: { row: 2, field: 'temp' }, reading: -2.5, skipProduct: false, recordedAt: at });
  assert.equal(second.cells[2].temp?.history.length, 2);
});

test('mark product empty advances to the next row, or stays on the last row', () => {
  const mid = applyProductEmpty({ cells: emptyCells(), focused: { row: 0, field: 'product' }, recordedAt: at });
  assert.equal(mid.cells[0].product?.state, 'empty');
  assert.deepEqual(mid.nextFocus, { row: 1, field: 'temp' });
  assert.equal(mid.status, 'Product saved on this phone. Next row selected.');

  const last = applyProductEmpty({ cells: emptyCells(2), focused: { row: 1, field: 'product' }, recordedAt: at, rowCount: 2 });
  assert.deepEqual(last.nextFocus, { row: 1, field: 'product' });
  assert.equal(last.status, 'Product saved on this phone. All 50 rows are complete.');
});

test('clear cell wipes a recorded cell back to untouched on either field and keeps focus', () => {
  const saved = applyManualReading({ cells: emptyCells(), focused: { row: 2, field: 'temp' }, reading: -16.4, skipProduct: false, recordedAt: at });
  const clearedTemp = applyCellClear({ cells: saved.cells, focused: { row: 2, field: 'temp' }, recordedAt: at });
  // Untouched ("—"), not the recorded-empty state: no entry at all.
  assert.equal(clearedTemp.cells[2].temp, undefined);
  assert.deepEqual(clearedTemp.nextFocus, { row: 2, field: 'temp' });
  assert.equal(clearedTemp.status, 'Cell cleared. Enter a new reading or move to another cell.');

  const savedProduct = applyManualReading({ cells: clearedTemp.cells, focused: { row: 2, field: 'product' }, reading: -5, skipProduct: false, recordedAt: at });
  const clearedProduct = applyCellClear({ cells: savedProduct.cells, focused: { row: 2, field: 'product' }, recordedAt: at });
  assert.equal(clearedProduct.cells[2].product, undefined);

  // A recorded-empty product (Mark empty) is wiped to untouched too.
  const emptied = applyProductEmpty({ cells: savedProduct.cells, focused: { row: 2, field: 'product' }, recordedAt: at });
  assert.equal(emptied.cells[2].product?.state, 'empty');
  const wipedEmpty = applyCellClear({ cells: emptied.cells, focused: { row: 2, field: 'product' }, recordedAt: at });
  assert.equal(wipedEmpty.cells[2].product, undefined);
});
