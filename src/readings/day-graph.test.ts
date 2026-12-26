import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatLocalDateTime,
  isValidLocalDay,
  isValidUtcDay,
  localDateRangeToMs,
  localDayHourSlots,
  localDayKey,
  parseLocalDateInput,
  utcDayKey,
} from './day-graph.js';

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
