import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cellKey, type SessionPayload } from './voiding.js';
import type { LayoutVersion } from './layouts.js';
import {
  countOutOfRangeReadings,
  findOutOfRangeReadings,
  findUnitType,
  highlightForCell,
  highlightForRow,
  isValueOutOfRange,
  parseLimitInput,
  unitTypeForRow,
  validateUnitTypes,
} from './unit-types.js';

const freezerType = {
  id: 'freezer-type',
  name: 'Freezer',
  limits: { temp: { min: -25, max: -18 }, product: { min: -25, max: -15 } },
};
const coolerTypeV1 = {
  id: 'cooler-type',
  name: 'Cooler',
  limits: { temp: { min: 0, max: 5 }, product: { min: null, max: 8 } },
};
const coolerTypeV2 = {
  id: 'cooler-type',
  name: 'Cooler',
  limits: { temp: { min: 2, max: 8 }, product: { min: null, max: 10 } },
};

/** v1: rows 1-3 Freezers, rows 4-20 Coolers (cooler limits 0..5). */
function layoutV1(): LayoutVersion {
  return {
    version: 2,
    layoutVersion: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    unitTypes: [freezerType, coolerTypeV1],
    sections: [
      { name: 'Freezers', fromRow: 1, toRow: 3, unitTypeId: 'freezer-type' },
      { name: 'Coolers', fromRow: 4, toRow: 20, unitTypeId: 'cooler-type' },
    ],
  };
}

/** v2: rows 4-20 re-ranged to Deep freeze (freezer limits); cooler limits widen. */
function layoutV2(): LayoutVersion {
  return {
    version: 2,
    layoutVersion: 2,
    effectiveFrom: '2026-02-01T00:00:00.000Z',
    unitTypes: [freezerType, coolerTypeV2],
    sections: [
      { name: 'Freezers', fromRow: 1, toRow: 3, unitTypeId: 'freezer-type' },
      { name: 'Deep freeze', fromRow: 4, toRow: 20, unitTypeId: 'freezer-type' },
      { name: 'Coolers', fromRow: 21, toRow: 40, unitTypeId: 'cooler-type' },
    ],
  };
}

const history = [layoutV1(), layoutV2()];

test('validateUnitTypes normalizes and rejects inverted limits, duplicates, blank names', () => {
  assert.deepEqual(validateUnitTypes([]), []);
  assert.deepEqual(
    validateUnitTypes([{ id: ' t ', name: ' T ', limits: { temp: { min: 0, max: null }, product: { min: null, max: 5 } } }]),
    [{ id: 't', name: 'T', limits: { temp: { min: 0, max: null }, product: { min: null, max: 5 } } }],
  );
  assert.throws(
    () => validateUnitTypes([{ id: 't', name: 'T', limits: { temp: { min: 5, max: 0 }, product: { min: null, max: null } } }]),
    /minimum limit must not exceed/,
  );
  assert.throws(
    () => validateUnitTypes([freezerType, { ...freezerType, name: 'Other' }]),
    /duplicate/i,
  );
  assert.throws(
    () => validateUnitTypes([freezerType, { ...coolerTypeV1, id: 'other-id', name: 'Freezer' }]),
    /duplicate/i,
  );
  assert.throws(
    () => validateUnitTypes([{ id: 't', name: '  ', limits: { temp: { min: null, max: null }, product: { min: null, max: null } } }]),
    /needs a name/,
  );
  assert.throws(() => validateUnitTypes('nope'), /must be a list/);
  assert.equal(findUnitType([freezerType, coolerTypeV1], 'cooler-type')?.name, 'Cooler');
  assert.equal(findUnitType([freezerType], 'missing'), undefined);
});

test('limit input parsing: blank is unbounded, numbers parse, junk fails', () => {
  assert.equal(parseLimitInput('', 'temp minimum'), null);
  assert.equal(parseLimitInput('   ', 'temp minimum'), null);
  assert.equal(parseLimitInput(' -18.5 ', 'temp minimum'), -18.5);
  assert.equal(parseLimitInput('+4', 'temp maximum'), 4);
  assert.throws(() => parseLimitInput('abc', 'temp minimum'), /must be a number/);
  assert.throws(() => parseLimitInput('1e999', 'temp minimum'), /must be a number/);
  assert.throws(() => parseLimitInput('--5', 'temp minimum'), /must be a number/);
});

test('range checks are inclusive at both bounds and null bounds never exclude', () => {
  const range = { min: -20, max: -15 };
  assert.equal(isValueOutOfRange(-20, range), false);
  assert.equal(isValueOutOfRange(-15, range), false);
  assert.equal(isValueOutOfRange(-17.5, range), false);
  assert.equal(isValueOutOfRange(-20.1, range), true);
  assert.equal(isValueOutOfRange(-14.9, range), true);
  assert.equal(isValueOutOfRange(999, { min: null, max: null }), false);
  assert.equal(isValueOutOfRange(-999, { min: 0, max: null }), true);
  assert.equal(isValueOutOfRange(999, { min: null, max: 8 }), true);
});

test('highlighting: empty and not-recorded are never highlighted, voided never counts', () => {
  const range = { min: -20, max: -15 };
  assert.equal(highlightForCell({ state: 'value', value: -10 }, range), 'out-of-range');
  assert.equal(highlightForCell({ state: 'value', value: -18 }, range), 'in-range');
  assert.equal(highlightForCell({ state: 'value', value: 99 }, { min: null, max: null }), 'no-limit');
  assert.equal(highlightForCell({ state: 'value', value: 99 }, null), 'no-limit');
  assert.equal(highlightForCell({ state: 'empty' }, range), 'not-a-value');
  assert.equal(highlightForCell({ state: 'not-recorded' }, range), 'not-a-value');
  assert.equal(highlightForCell({ state: 'value', value: -10 }, range, true), 'voided');
});

test('limits follow the section effective at the reading hour, not the latest (#168)', () => {
  assert.equal(unitTypeForRow(history, 10, '2026-01-15T12:00:00.000Z')?.id, 'cooler-type');
  assert.equal(unitTypeForRow(history, 10, '2026-02-15T12:00:00.000Z')?.id, 'freezer-type');
  // Gap rows and pre-layout hours have no type.
  assert.equal(unitTypeForRow(history, 45, '2026-02-15T12:00:00.000Z'), undefined);
  assert.equal(unitTypeForRow(history, 30, '2026-01-15T12:00:00.000Z'), undefined);
  assert.equal(unitTypeForRow(history, 10, '2025-06-15T12:00:00.000Z'), undefined);
  assert.equal(unitTypeForRow([], 10, '2026-02-15T12:00:00.000Z'), undefined);
  // Opt-in earliest fallback (History graph threshold scoring): the
  // same pre-first-version instant resolves through the earliest
  // version instead of undefined; with no versions it stays undefined.
  assert.equal(unitTypeForRow(history, 10, '2025-06-15T12:00:00.000Z', { fallbackToEarliest: true })?.id, 'cooler-type');
  assert.equal(unitTypeForRow([], 10, '2025-06-15T12:00:00.000Z', { fallbackToEarliest: true }), undefined);

  const reading3 = { state: 'value' as const, value: 3, history: [] };
  // 3°C is in range for v1 Coolers (0..5) at row 10 in January...
  assert.equal(highlightForRow(history, 10, '2026-01-15T12:00:00.000Z', 'temp', reading3), 'in-range');
  // ...but out of range under v2's Deep freeze (max -18) in February.
  assert.equal(highlightForRow(history, 10, '2026-02-15T12:00:00.000Z', 'temp', reading3), 'out-of-range');
  // Row 30: no section in v1 (no-limit); v2 Cooler limits are 2..8.
  assert.equal(highlightForRow(history, 30, '2026-01-15T12:00:00.000Z', 'temp', reading3), 'no-limit');
  assert.equal(highlightForRow(history, 30, '2026-02-15T12:00:00.000Z', 'temp', reading3), 'in-range');
  const reading10 = { state: 'value' as const, value: 10, history: [] };
  assert.equal(highlightForRow(history, 30, '2026-02-15T12:00:00.000Z', 'temp', reading10), 'out-of-range');
  // Voided readings are never highlighted even when out of range.
  assert.equal(highlightForRow(history, 10, '2026-02-15T12:00:00.000Z', 'temp', reading3, true), 'voided');
});

const hourSlot = '2026-01-15T12:00:00.000Z';
function payloadWith(rows: SessionPayload['rows']): SessionPayload {
  return { version: 1, hourSlot, rows };
}
const valueCell = (value: number) => ({ state: 'value' as const, value, history: [{ state: 'value' as const, value, recordedAt: hourSlot }] });
const emptyCell = { state: 'empty' as const, history: [{ state: 'empty' as const, recordedAt: hourSlot }] };
const missingCell = { state: 'not-recorded' as const, history: [] };

test('session out-of-range counting includes only counted readings and names section and type', () => {
  const payload = payloadWith([
    // Row 1 -> Freezers: temp -10 is above -18 (out), product -20 in range.
    { number: 1, temp: valueCell(-10), product: valueCell(-20) },
    // Row 10 -> Coolers (v1): temp 3 in range, product empty (never highlighted).
    { number: 10, temp: valueCell(3), product: emptyCell },
    // Row 2 -> Freezers: temp out of range but voided; product not recorded.
    { number: 2, temp: valueCell(0), product: missingCell },
    // Row 45 -> no section: never counted.
    { number: 45, temp: valueCell(99), product: valueCell(99) },
  ]);
  const voids = new Set([cellKey(2, 'temp')]);

  const readings = findOutOfRangeReadings(payload, history, voids);
  assert.deepEqual(readings.map(r => [r.row, r.field, r.sectionName, r.unitTypeId, r.value]), [
    [1, 'temp', 'Freezers', 'freezer-type', -10],
  ]);
  assert.deepEqual(readings[0].range, { min: -25, max: -18 });
  assert.equal(countOutOfRangeReadings(payload, history, voids), 1);
  // Restoring the voided cell makes its reading count again.
  assert.equal(countOutOfRangeReadings(payload, history, new Set()), 2);
  // Without any layout version nothing can be highlighted.
  assert.equal(countOutOfRangeReadings(payload, [], new Set()), 0);
  assert.equal(countOutOfRangeReadings(payload, history, new Set()), 2);
});
