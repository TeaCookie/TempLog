import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addDays,
  assignmentCellKey,
  formatGridDate,
  groupSelectedCellsByDate,
  isValidCalendarDate,
  parseAssignmentCellKey,
  weekDates,
  weekStartForDate,
} from './assignment-grid.js';

test('week start is the Monday of the containing week', () => {
  // 2026-12-07 is a Monday; the Sunday before it belongs to the prior week.
  assert.equal(weekStartForDate('2026-12-07'), '2026-12-07');
  assert.equal(weekStartForDate('2026-12-09'), '2026-12-07');
  assert.equal(weekStartForDate('2026-12-13'), '2026-12-07');
  assert.equal(weekStartForDate('2026-12-06'), '2026-11-30');
  assert.equal(weekStartForDate('2027-01-01'), '2026-12-28');
});

test('week dates are seven consecutive days across month and year boundaries', () => {
  assert.deepEqual(weekDates('2026-12-28'), [
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31',
    '2027-01-01', '2027-01-02', '2027-01-03',
  ]);
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('cell keys round-trip and reject invalid hours and dates', () => {
  assert.deepEqual(parseAssignmentCellKey(assignmentCellKey('2026-12-07', 9)), { date: '2026-12-07', hour: 9 });
  assert.equal(parseAssignmentCellKey('2026-12-07:24'), null);
  assert.equal(parseAssignmentCellKey('2026-12-07:-1'), null);
  assert.equal(parseAssignmentCellKey('2026-02-30:9'), null);
  assert.equal(parseAssignmentCellKey('nope'), null);
  assert.equal(isValidCalendarDate('2026-12-07'), true);
  assert.equal(isValidCalendarDate('07/12/2026'), false);
});

test('selected cells group by date with sorted, de-duplicated hours', () => {
  const grouped = groupSelectedCellsByDate(new Set([
    '2026-12-08:10',
    '2026-12-07:9',
    '2026-12-07:9',
    '2026-12-07:8',
    '2026-12-08:9',
    'bogus',
  ]));
  assert.deepEqual(grouped.get('2026-12-07'), [8, 9]);
  assert.deepEqual(grouped.get('2026-12-08'), [9, 10]);
  assert.equal(grouped.size, 2);
  assert.equal(groupSelectedCellsByDate([]).size, 0);
});

test('grid date labels come from the date string, not a timezone conversion', () => {
  assert.equal(formatGridDate('2026-12-08'), '8 Dec');
  assert.equal(formatGridDate('2027-01-01'), '1 Jan');
});
