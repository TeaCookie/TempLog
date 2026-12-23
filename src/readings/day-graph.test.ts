import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildDayGraphReadings,
  dayGraphBounds,
  dayGraphFieldPoints,
  formatLocalDateTime,
  isValidLocalDay,
  isValidUtcDay,
  localDateRangeToMs,
  localDayHourSlots,
  localDayKey,
  parseLocalDateInput,
  utcDayKey,
  type DayGraphSession,
} from './day-graph.js';
import type { CellChange, SessionPayload } from './voiding.js';

type CellSpec = { state: 'value'; value: number; history: CellChange[] } | { state: 'empty'; history: CellChange[] } | { state: 'not-recorded'; history: [] };

function cellFromHistory(history: CellChange[]): CellSpec {
  const last = history[history.length - 1];
  if (!last) return { state: 'not-recorded', history: [] };
  return last.state === 'value'
    ? { state: 'value', value: last.value, history }
    : { state: 'empty', history };
}

function payload(hourSlot: string, rows: Map<number, { temp?: CellChange[]; product?: CellChange[] }>): SessionPayload {
  return {
    version: 1,
    hourSlot,
    rows: Array.from({ length: 50 }, (_, index) => {
      const spec = rows.get(index + 1);
      return {
        number: index + 1,
        temp: cellFromHistory(spec?.temp ?? []),
        product: cellFromHistory(spec?.product ?? []),
      };
    }),
  };
}

const value = (at: string, temp: number): CellChange => ({ state: 'value', value: temp, recordedAt: at });
const empty = (at: string): CellChange => ({ state: 'empty', recordedAt: at });

function session(
  sessionId: string,
  accountId: string,
  hourSlot: string,
  loaded: SessionPayload,
  voids?: DayGraphSession['voids'],
): DayGraphSession {
  return { sessionId, accountId, hourSlot, payload: loaded, voids };
}

test('readings from two recorders for one row over one day both appear (exact view)', () => {
  const day = '2026-12-07';
  const recorderA = session('session-a', 'recorder-a@example.test', '2026-12-07T12:00:00.000Z', payload('2026-12-07T12:00:00.000Z', new Map([
    [3, {
      temp: [value('2026-12-07T12:05:00.000Z', -16.4)],
      product: [value('2026-12-07T12:06:00.000Z', -15.0)],
    }],
    [4, { temp: [value('2026-12-07T12:05:00.000Z', 99)] }],
  ])));
  const recorderB = session('session-b', 'recorder-b@example.test', '2026-12-07T12:00:00.000Z', payload('2026-12-07T12:00:00.000Z', new Map([
    [3, {
      temp: [value('2026-12-07T12:04:00.000Z', -16.9), value('2026-12-07T12:05:00.000Z', -16.1)],
      product: [empty('2026-12-07T12:06:30.000Z')],
    }],
  ])));
  const otherDay = session('session-c', 'recorder-a@example.test', '2026-12-08T12:00:00.000Z', payload('2026-12-08T12:00:00.000Z', new Map([
    [3, { temp: [value('2026-12-08T12:05:00.000Z', 1)] }],
  ])));

  const points = buildDayGraphReadings([recorderA, otherDay, recorderB], { day, row: 3 });

  // Every reading: A temp+product, B temp x2 (full history) + empty product.
  // The other-day session and row 4 never appear.
  assert.equal(points.length, 5);
  assert.deepEqual(
    points.map(point => [point.field, point.kind, point.value, point.accountId]),
    [
      ['temp', 'value', -16.9, 'recorder-b@example.test'],
      ['temp', 'value', -16.4, 'recorder-a@example.test'],
      ['temp', 'value', -16.1, 'recorder-b@example.test'],
      ['product', 'value', -15.0, 'recorder-a@example.test'],
      ['product', 'empty', null, 'recorder-b@example.test'],
    ],
  );
  // Sorted by recorded time; identical-slot readings from both recorders kept.
  const times = points.map(point => point.timeMs);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(new Set(points.map(point => point.sessionId)).size, 2);
  const temps = dayGraphFieldPoints(points, 'temp');
  assert.deepEqual(temps.map(point => point.value), [-16.9, -16.4, -16.1]);
});

test('voided readings stay visible but uncounted; empty stays distinct from value', () => {
  const loaded = payload('2026-12-07T09:00:00.000Z', new Map([
    [1, {
      temp: [value('2026-12-07T09:01:00.000Z', -4.0)],
      product: [empty('2026-12-07T09:02:00.000Z')],
    }],
  ]));
  const voided = buildDayGraphReadings(
    [session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', loaded, [{ row: 1, field: 'temp' }])],
    { day: '2026-12-07', row: 1 },
  );
  assert.equal(voided.length, 2);
  assert.deepEqual(
    voided.map(point => [point.field, point.kind, point.voided, point.counted]),
    [['temp', 'value', true, false], ['product', 'empty', false, false]],
  );

  const restored = buildDayGraphReadings(
    [session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', loaded, [{ row: 1, field: 'temp', voided: false }])],
    { day: '2026-12-07', row: 1 },
  );
  assert.equal(restored[0].voided, false);
  assert.equal(restored[0].counted, true);
});

test('invalid day or row yields no points; malformed history is skipped', () => {
  const malformedHistory = [
    value('2026-12-07T09:01:00.000Z', -4.0),
    { state: 'value', value: Number.NaN, recordedAt: '2026-12-07T09:02:00.000Z' },
    { state: 'value', value: 3, recordedAt: 'not-a-date' },
    { state: 'missed', recordedAt: '2026-12-07T09:03:00.000Z' },
  ] as unknown as CellChange[];
  const good = session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', payload('2026-12-07T09:00:00.000Z', new Map([
    [2, { temp: malformedHistory }],
  ])));
  assert.deepEqual(buildDayGraphReadings([good], { day: '2026-12-07', row: 0 }), []);
  assert.deepEqual(buildDayGraphReadings([good], { day: '2026-12-07', row: 51 }), []);
  assert.deepEqual(buildDayGraphReadings([good], { day: '2026-12-07', row: 2.5 }), []);
  assert.deepEqual(buildDayGraphReadings([good], { day: '07/12/2026', row: 2 }), []);
  const points = buildDayGraphReadings([good], { day: '2026-12-07', row: 2 });
  assert.equal(points.length, 1);
  assert.equal(points[0].value, -4.0);
});

test('a repeated session id is counted once; distinct recorder sessions are both kept', () => {
  const loaded = payload('2026-12-07T09:00:00.000Z', new Map([[1, { temp: [value('2026-12-07T09:01:00.000Z', -4.0)] }]]));
  const first = session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', loaded);
  const sameReadingOtherRecorder = session('s2', 'recorder-b', '2026-12-07T09:00:00.000Z', loaded);
  const points = buildDayGraphReadings([first, first, sameReadingOtherRecorder], { day: '2026-12-07', row: 1 });
  assert.equal(points.length, 2);
  assert.deepEqual(points.map(point => point.accountId), ['recorder-a', 'recorder-b']);
});

test('utc day helpers validate real calendar dates', () => {
  assert.equal(isValidUtcDay('2026-12-07'), true);
  assert.equal(isValidUtcDay('2024-02-29'), true);
  assert.equal(isValidUtcDay('2026-02-30'), false);
  assert.equal(isValidUtcDay('2026-13-01'), false);
  assert.equal(isValidUtcDay('2026-12-7'), false);
  assert.equal(isValidUtcDay(''), false);
  assert.equal(utcDayKey('2026-12-07T23:59:59.000Z'), '2026-12-07');
  assert.equal(utcDayKey('2026-12-08T00:00:00.000Z'), '2026-12-08');
  assert.equal(utcDayKey('not-a-date'), null);
});

test('local day helpers parse, range and slot in the local calendar', () => {
  assert.equal(parseLocalDateInput('2026-12-07'), new Date(2026, 11, 7).getTime());
  assert.equal(parseLocalDateInput('2026-02-30'), null);
  assert.equal(isValidLocalDay('2026-12-07'), true);
  assert.equal(isValidLocalDay('2026-02-30'), false);
  assert.deepEqual(localDateRangeToMs('2026-12-07', '2026-12-07'), {
    fromMs: new Date(2026, 11, 7).getTime(),
    toMs: new Date(2026, 11, 8).getTime(),
  });
  assert.equal(localDateRangeToMs('2026-12-08', '2026-12-07'), null);
  const slots = localDayHourSlots('2026-12-07');
  assert.ok(slots.length >= 23 && slots.length <= 25, `expected 23-25 slots, got ${slots.length}`);
  for (const slot of slots) {
    assert.equal(localDayKey(slot), '2026-12-07');
    assert.equal(Date.parse(slot) % 3_600_000, 0);
  }
  assert.deepEqual(localDayHourSlots('2026-02-30'), []);
  assert.match(formatLocalDateTime(new Date(2026, 11, 7, 9, 5).getTime()), /^2026-12-07 09:05$/);
});

test('bounds span value points and are null without any value', () => {
  const loaded = payload('2026-12-07T09:00:00.000Z', new Map([
    [1, { temp: [value('2026-12-07T09:01:00.000Z', -16.4), value('2026-12-07T09:31:00.000Z', -4.0)], product: [empty('2026-12-07T09:02:00.000Z')] }],
  ]));
  const points = buildDayGraphReadings([session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', loaded)], { day: '2026-12-07', row: 1 });
  const bounds = dayGraphBounds(points);
  assert.ok(bounds);
  assert.equal(bounds.minValue, -16.4);
  assert.equal(bounds.maxValue, -4.0);
  assert.equal(bounds.minTimeMs, Date.parse('2026-12-07T09:01:00.000Z'));
  assert.equal(bounds.maxTimeMs, Date.parse('2026-12-07T09:31:00.000Z'));

  const emptyOnly = buildDayGraphReadings(
    [session('s1', 'recorder-a', '2026-12-07T09:00:00.000Z', payload('2026-12-07T09:00:00.000Z', new Map([[1, { temp: [empty('2026-12-07T09:01:00.000Z')] }]])))],
    { day: '2026-12-07', row: 1 },
  );
  assert.equal(emptyOnly.length, 1);
  assert.equal(dayGraphBounds(emptyOnly), null);
  assert.equal(dayGraphBounds([]), null);
});
