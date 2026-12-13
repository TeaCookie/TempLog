import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { countOutOfRange, formatNewUploadBody, isValidReadingLimits, type ReadingLimits } from './out-of-range.js';

const limits: ReadingLimits = {
  '1': { temp: { min: -20, max: -10 }, product: { min: 0, max: 5 } },
  '2': { temp: { min: -5, max: 5 } },
};

function cell(state: string, value?: number) {
  return value === undefined ? { state, history: [] } : { state, value, history: [] };
}

const payload = {
  rows: [
    { number: 1, temp: cell('value', -25), product: cell('value', 5) },
    { number: 2, temp: cell('value', 5), product: cell('value', 99) },
    { number: 3, temp: cell('value', -100), product: cell('value', -100) },
  ],
};

test('counts only value cells outside their configured limits, bounds inclusive', () => {
  // Row 1 temp -25 is below -20 (out); product 5 is on the max bound (in).
  // Row 2 temp 5 is on the max bound (in); product has no limit (unchecked).
  // Row 3 has no limits at all (unchecked).
  assert.deepEqual(countOutOfRange(payload, limits), { count: 1, checked: 3 });
});

test('never counts empty or not-recorded cells', () => {
  const sparse = {
    rows: [
      { number: 1, temp: cell('empty'), product: cell('not-recorded') },
      { number: 2, temp: cell('value', 50) },
    ],
  };
  assert.deepEqual(countOutOfRange(sparse, limits), { count: 1, checked: 1 });
});

test('returns null when nothing could be checked, so no count is invented', () => {
  assert.equal(countOutOfRange(payload, {}), null);
  assert.equal(countOutOfRange({ rows: [] }, limits), null);
  assert.equal(countOutOfRange(null, limits), null);
  assert.equal(countOutOfRange({ rows: 'nope' }, limits), null);
  assert.equal(countOutOfRange(payload, null), null);
  assert.equal(countOutOfRange(payload, undefined), null);
});

test('falls back to 1-based row position when a row number is missing', () => {
  const unnumbered = { rows: [{ temp: cell('value', 0), product: cell('empty') }] };
  // Position 1 uses row 1 limits (-20..-10), so 0 is out of range.
  assert.deepEqual(countOutOfRange(unnumbered, limits), { count: 1, checked: 1 });
});

test('validates the device-local limits shape (#29 seam)', () => {
  assert.equal(isValidReadingLimits({}), true);
  assert.equal(isValidReadingLimits(limits), true);
  assert.equal(isValidReadingLimits(null), false);
  assert.equal(isValidReadingLimits([]), false);
  assert.equal(isValidReadingLimits({ '0': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '51': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '01': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '1': { temp: { min: 2, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '1': { temp: { min: Number.NaN, max: 1 } } }), false);
  assert.equal(isValidReadingLimits({ '1': {} }), false);
  assert.equal(isValidReadingLimits({ '1': { temp: { min: 0, max: 1 }, humidity: { min: 0, max: 1 } } }), true);
  // Invalid limits must never produce a count.
  assert.equal(countOutOfRange(payload, { '1': { temp: { min: 5, max: -5 } } }), null);
});

test('formats the generic notice and the opt-in count notice', () => {
  assert.equal(formatNewUploadBody(null), 'A new session arrived.');
  assert.equal(formatNewUploadBody(0), 'A new session arrived. 0 readings out of range.');
  assert.equal(formatNewUploadBody(1), 'A new session arrived. 1 reading out of range.');
  assert.equal(formatNewUploadBody(3), 'A new session arrived. 3 readings out of range.');
});

test('public/push-alert.js twin counts identically to the TS module', () => {
  const source = readFileSync(new URL('../../public/push-alert.js', import.meta.url), 'utf8');
  const sandbox: Record<string, unknown> = { console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const twin = (sandbox as { TempLogPushAlert: {
    countOutOfRange(p: unknown, l: unknown): unknown;
    formatNewUploadBody(c: number | null): string;
    isValidLimits(v: unknown): boolean;
  } }).TempLogPushAlert;
  // JSON round-trip: the vm twin's objects have a different prototype.
  assert.equal(
    JSON.stringify(twin.countOutOfRange(payload, limits)),
    JSON.stringify(countOutOfRange(payload, limits)),
  );
  assert.equal(twin.countOutOfRange(payload, {}), null);
  assert.equal(twin.isValidLimits({ '51': { temp: { min: 0, max: 1 } } }), false);
  assert.equal(twin.formatNewUploadBody(null), formatNewUploadBody(null));
  assert.equal(twin.formatNewUploadBody(2), formatNewUploadBody(2));
});
