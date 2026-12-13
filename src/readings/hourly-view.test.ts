import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildHourlySeries,
  enumerateHourSlots,
  formatHourlyPoint,
  hourSlotsForUtcDay,
  hourStartIso,
  hourlyAxis,
  isCountedHourlyPoint,
  type HourlySessionInput,
} from './hourly-view.js';
import {
  voidKeySet,
  type CellChange,
  type SessionCell,
  type SessionPayload,
} from './voiding.js';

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

function session(
  sessionId: string,
  hourSlot: string,
  rows: Array<{ number: number; temp: CellChange[]; product: CellChange[] }>,
  voids?: ReadonlySet<string>,
): HourlySessionInput {
  const payload: SessionPayload = {
    version: 1,
    hourSlot,
    rows: rows.map(row => ({ number: row.number, temp: cell(row.temp), product: cell(row.product) })),
  };
  return { sessionId, hourSlot, payload, voids };
}

const H12 = '2026-12-07T12:00:00.000Z';
const H13 = '2026-12-07T13:00:00.000Z';
const H14 = '2026-12-07T14:00:00.000Z';

test('hourly view keeps only the latest correction within the hour', () => {
  const series = buildHourlySeries([
    session('s1', H12, [{
      number: 1,
      temp: [valueAt(-16.4, '2026-12-07T12:05:00.000Z'), valueAt(-14.4, '2026-12-07T12:40:00.000Z')],
      product: [emptyAt('2026-12-07T12:06:00.000Z')],
    }]),
  ], 1);
  assert.equal(series.length, 1);
  assert.deepEqual(series[0].temp, {
    kind: 'value', hourSlot: H12, recordedAt: '2026-12-07T12:40:00.000Z',
    value: -14.4, voided: false, sessionId: 's1',
  });
  assert.equal(series[0].product.kind, 'empty');
});

test('readings from two recorders in one hour collapse to the latest recordedAt', () => {
  const recorderA = session('recorder-a', H12, [{
    number: 1,
    temp: [valueAt(-16.4, '2026-12-07T12:10:00.000Z')],
    product: [emptyAt('2026-12-07T12:11:00.000Z')],
  }]);
  const recorderB = session('recorder-b', H12, [{
    number: 1,
    temp: [valueAt(-15.0, '2026-12-07T12:50:00.000Z')],
    product: [valueAt(-15.5, '2026-12-07T12:09:00.000Z')],
  }]);
  // Input order must not matter for distinct recordedAt values.
  const series = buildHourlySeries([recorderB, recorderA], 1);
  assert.equal(series.length, 1);
  const temp = series[0].temp;
  assert.equal(temp.kind, 'value');
  if (temp.kind === 'value') {
    assert.equal(temp.value, -15.0);
    assert.equal(temp.sessionId, 'recorder-b');
  }
  // Product: recorder A's empty mark (12:11) is later than B's value (12:09).
  const product = series[0].product;
  assert.equal(product.kind, 'empty');
  if (product.kind === 'empty') assert.equal(product.sessionId, 'recorder-a');
});

test('a missed hour between sessions is a gap for both fields', () => {
  const series = buildHourlySeries([
    session('s1', H12, [{ number: 1, temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')], product: [emptyAt('2026-12-07T12:06:00.000Z')] }]),
    session('s2', H14, [{ number: 1, temp: [valueAt(-17, '2026-12-07T14:05:00.000Z')], product: [emptyAt('2026-12-07T14:06:00.000Z')] }]),
  ], 1);
  assert.deepEqual(series.map(row => row.hourSlot), [H12, H13, H14]);
  assert.deepEqual(series[1].temp, { kind: 'gap', hourSlot: H13 });
  assert.deepEqual(series[1].product, { kind: 'gap', hourSlot: H13 });
  assert.equal(formatHourlyPoint(series[1].product), 'Gap (missed)');
});

test('empty product is distinct from a missed hour', () => {
  const series = buildHourlySeries([
    session('s1', H12, [{
      number: 1,
      temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')],
      product: [emptyAt('2026-12-07T12:06:00.000Z')],
    }]),
    session('s2', H14, [{
      number: 1,
      temp: [valueAt(-17, '2026-12-07T14:05:00.000Z')],
      product: [emptyAt('2026-12-07T14:06:00.000Z')],
    }]),
  ], 1);
  const emptyHour = series[0].product;
  const missedHour = series[1].product;
  assert.equal(emptyHour.kind, 'empty');
  assert.equal(missedHour.kind, 'gap');
  assert.notEqual(emptyHour.kind, missedHour.kind);
  assert.equal(formatHourlyPoint(emptyHour), 'Empty');
  assert.equal(formatHourlyPoint(missedHour), 'Gap (missed)');
});

test('a not-recorded cell in an existing session is a gap, not empty', () => {
  const series = buildHourlySeries([
    session('s1', H12, [
      { number: 1, temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')], product: [emptyAt('2026-12-07T12:06:00.000Z')] },
      { number: 2, temp: [], product: [] },
    ]),
  ], 2);
  assert.deepEqual(series[0].temp, { kind: 'gap', hourSlot: H12 });
  assert.deepEqual(series[0].product, { kind: 'gap', hourSlot: H12 });

  // A row absent from the payload gaps the same way.
  const missingRow = buildHourlySeries([
    session('s1', H12, [{ number: 1, temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')], product: [] }]),
  ], 9);
  assert.equal(missingRow[0].temp.kind, 'gap');
  assert.equal(missingRow[0].product.kind, 'gap');
});

test('voided latest readings stay visible as voided and never count', () => {
  const voids = voidKeySet([{ row: 1, field: 'temp' }, { row: 1, field: 'product' }]);
  const input = session('s1', H12, [{
    number: 1,
    temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')],
    product: [emptyAt('2026-12-07T12:06:00.000Z')],
  }], voids);
  const series = buildHourlySeries([input], 1);
  const temp = series[0].temp;
  assert.equal(temp.kind, 'value');
  if (temp.kind === 'value') assert.equal(temp.voided, true);
  assert.equal(isCountedHourlyPoint(temp), false);
  assert.equal(formatHourlyPoint(temp), '-16 °C (void, excluded)');
  const product = series[0].product;
  assert.equal(product.kind, 'empty');
  if (product.kind === 'empty') assert.equal(product.voided, true);
  assert.equal(isCountedHourlyPoint(product), false);

  // Restoring the annotations immediately makes the same reading count.
  const restored = buildHourlySeries([session('s1', H12, [{
    number: 1,
    temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')],
    product: [emptyAt('2026-12-07T12:06:00.000Z')],
  }])], 1);
  assert.equal(isCountedHourlyPoint(restored[0].temp), true);
  assert.equal(formatHourlyPoint(restored[0].temp), '-16 °C');
});

test('slot helpers floor to the UTC hour and enumerate inclusively', () => {
  assert.equal(hourStartIso('2026-12-07T12:40:33.500Z'), H12);
  assert.equal(hourStartIso('not-a-date'), null);
  assert.deepEqual(enumerateHourSlots(H12, H14), [H12, H13, H14]);
  assert.deepEqual(enumerateHourSlots(H14, H12), []);
  const day = hourSlotsForUtcDay('2026-12-07');
  assert.equal(day.length, 24);
  assert.equal(day[0], '2026-12-07T00:00:00.000Z');
  assert.equal(day[23], '2026-12-07T23:00:00.000Z');
  assert.throws(() => hourSlotsForUtcDay('2026-13-07'), /Invalid UTC day/);
  assert.throws(() => hourSlotsForUtcDay('07-12-2026'), /Invalid UTC day/);
});

test('default axis spans earliest to latest session; explicit axis shows whole days', () => {
  const late = session('s2', H14, [{ number: 1, temp: [valueAt(-17, '2026-12-07T14:05:00.000Z')], product: [] }]);
  const early = session('s1', H12, [{ number: 1, temp: [valueAt(-16, '2026-12-07T12:05:00.000Z')], product: [] }]);
  assert.deepEqual(hourlyAxis([late, early]), [H12, H13, H14]);
  assert.deepEqual(hourlyAxis([]), []);
  assert.deepEqual(buildHourlySeries([], 1), []);

  const wholeDay = buildHourlySeries([early], 1, hourSlotsForUtcDay('2026-12-07'));
  assert.equal(wholeDay.length, 24);
  assert.equal(wholeDay[0].temp.kind, 'gap');
  assert.equal(wholeDay[12].temp.kind, 'value');
  assert.equal(wholeDay[23].temp.kind, 'gap');
});

test('invalid row numbers are rejected', () => {
  assert.throws(() => buildHourlySeries([], 0), RangeError);
  assert.throws(() => buildHourlySeries([], 1.5), RangeError);
  assert.throws(() => buildHourlySeries([], Number.NaN), RangeError);
});
