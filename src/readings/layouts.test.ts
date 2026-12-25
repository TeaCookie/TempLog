import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  annotateSessionRows,
  assertValidLayoutVersion,
  groupBySection,
  guardedSaveInstant,
  layoutEffectiveAt,
  layoutHistoryErrors,
  layoutVersionErrors,
  nextLayoutVersionNumber,
  resolveRowSection,
  sectionForRow,
  type LayoutVersion,
} from './layouts.js';

const freezerType = {
  id: 'freezer-type',
  name: 'Freezer',
  limits: { temp: { min: -25, max: -18 }, product: { min: -25, max: -15 } },
};
const coolerType = {
  id: 'cooler-type',
  name: 'Cooler',
  limits: { temp: { min: 0, max: 5 }, product: { min: null, max: 8 } },
};

/** v1: rows 4-20 are "Coolers" (cooler type); rows 1-3 are "Freezers". */
function layoutV1(): LayoutVersion {
  return {
    version: 2,
    layoutVersion: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    unitTypes: [freezerType, coolerType],
    sections: [
      { name: 'Freezers', fromRow: 1, toRow: 3, unitTypeId: 'freezer-type' },
      { name: 'Coolers', fromRow: 4, toRow: 20, unitTypeId: 'cooler-type' },
    ],
  };
}

/** v2 re-ranges rows 4-20 into a freezer section with different limits. */
function layoutV2(): LayoutVersion {
  return {
    version: 2,
    layoutVersion: 2,
    effectiveFrom: '2026-02-01T00:00:00.000Z',
    unitTypes: [
      freezerType,
      { ...coolerType, limits: { temp: { min: 2, max: 8 }, product: { min: null, max: 10 } } },
    ],
    sections: [
      { name: 'Freezers', fromRow: 1, toRow: 3, unitTypeId: 'freezer-type' },
      { name: 'Deep freeze', fromRow: 4, toRow: 20, unitTypeId: 'freezer-type' },
      { name: 'Coolers', fromRow: 21, toRow: 40, unitTypeId: 'cooler-type' },
    ],
  };
}

test('a well-formed layout version passes validation, gaps included', () => {
  assert.deepEqual(layoutVersionErrors(layoutV1()), []);
  assert.doesNotThrow(() => assertValidLayoutVersion(layoutV1()));
  // Rows 21-50 are in no section: gaps are allowed.
  assert.equal(sectionForRow(layoutV1(), 25), undefined);
  assert.equal(sectionForRow(layoutV1(), 4)?.name, 'Coolers');
});

test('validation rejects section problems: overlap, inverted range, bounds, unknown type', () => {
  const cases: Array<[string, (layout: LayoutVersion) => void, RegExp]> = [
    ['overlapping ranges', layout => { layout.sections.push({ name: 'Extra', fromRow: 20, toRow: 25, unitTypeId: 'cooler-type' }); }, /overlap/],
    ['fromRow after toRow', layout => { layout.sections[0] = { ...layout.sections[0], fromRow: 3, toRow: 1 }; }, /fromRow must not exceed/],
    ['fromRow zero', layout => { layout.sections[0] = { ...layout.sections[0], fromRow: 0 }; }, /between 1 and 50/],
    ['toRow 51', layout => { layout.sections[1] = { ...layout.sections[1], toRow: 51 }; }, /between 1 and 50/],
    ['fractional row', layout => { layout.sections[0] = { ...layout.sections[0], fromRow: 1.5 }; }, /between 1 and 50/],
    ['blank section name', layout => { layout.sections[0] = { ...layout.sections[0], name: '  ' }; }, /sections\[0\]\.name/],
    ['unknown unit type', layout => { layout.sections[0] = { ...layout.sections[0], unitTypeId: 'nope' }; }, /unitTypeId must name a unit type/],
    ['blank unit type id', layout => { layout.sections[0] = { ...layout.sections[0], unitTypeId: '' }; }, /unitTypeId must name a unit type/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const layout = layoutV1();
    mutate(layout);
    const errors = layoutVersionErrors(layout);
    assert.ok(errors.some(error => pattern.test(error)), `${name}: expected errors matching ${pattern}, got ${errors.join('; ')}`);
    assert.throws(() => assertValidLayoutVersion(layout), pattern, name);
  }
});

test('validation rejects unit-type problems: duplicate names/ids, inverted limits, junk limits', () => {
  const cases: Array<[string, (layout: LayoutVersion) => void, RegExp]> = [
    ['duplicate name', layout => { layout.unitTypes.push({ ...coolerType, id: 'other' }); }, /Duplicate unit type name/],
    ['duplicate id', layout => { layout.unitTypes.push({ ...freezerType, name: 'Other' }); }, /Duplicate unit type id/],
    ['blank name', layout => { layout.unitTypes[0] = { ...layout.unitTypes[0], name: '' }; }, /name must be a non-empty/],
    ['temp min over max', layout => { layout.unitTypes[0] = { ...layout.unitTypes[0], limits: { temp: { min: 5, max: 0 }, product: { min: null, max: null } } }; }, /minimum limit must not exceed/],
    ['product min over max', layout => { layout.unitTypes[1] = { ...layout.unitTypes[1], limits: { temp: { min: null, max: null }, product: { min: 9, max: 8 } } }; }, /minimum limit must not exceed/],
    ['non-numeric limit', layout => { layout.unitTypes[0] = { ...layout.unitTypes[0], limits: { temp: { min: 'cold' as unknown as number, max: null }, product: { min: null, max: null } } }; }, /must be a number or null/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const layout = layoutV1();
    mutate(layout);
    const errors = layoutVersionErrors(layout);
    assert.ok(errors.some(error => pattern.test(error)), `${name}: expected errors matching ${pattern}, got ${errors.join('; ')}`);
    assert.throws(() => assertValidLayoutVersion(layout), pattern, name);
  }
});

test('validation shows every problem at once and rejects the old door shape', () => {
  const layout = layoutV1();
  layout.sections.push({ name: 'Extra', fromRow: 20, toRow: 25, unitTypeId: 'missing-type' });
  layout.unitTypes[0] = { ...layout.unitTypes[0], limits: { temp: { min: 5, max: 0 }, product: { min: null, max: null } } };
  const errors = layoutVersionErrors(layout);
  assert.ok(errors.some(error => /overlap/.test(error)), errors.join('; '));
  assert.ok(errors.some(error => /unitTypeId must name/.test(error)), errors.join('; '));
  assert.ok(errors.some(error => /minimum limit must not exceed/.test(error)), errors.join('; '));

  // The retired #28 door/housing shape (version 1) fails validation;
  // there is no migration/compatibility path.
  const oldShape = {
    version: 1,
    layoutVersion: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    housings: [{ housingId: 'h1', label: 'North' }],
    doors: [{ doorId: 'd1', label: 'Door A', housingId: 'h1' }],
    rowToDoor: [{ row: 1, doorId: 'd1' }],
  };
  const oldErrors = layoutVersionErrors(oldShape);
  assert.ok(oldErrors.some(error => /version must be 2/.test(error)), oldErrors.join('; '));
  assert.ok(oldErrors.some(error => /unitTypes must be an array/.test(error)), oldErrors.join('; '));
  assert.ok(oldErrors.some(error => /sections must be an array/.test(error)), oldErrors.join('; '));
  assert.ok(layoutVersionErrors(null).length > 0);
  assert.ok(layoutVersionErrors({ ...layoutV1(), layoutVersion: 0 }).some(error => /layoutVersion/.test(error)));
  assert.ok(layoutVersionErrors({ ...layoutV1(), effectiveFrom: 'not-a-date' }).some(error => /effectiveFrom/.test(error)));
});

test('history validation requires increasing versions and effective dates', () => {
  assert.deepEqual(layoutHistoryErrors([layoutV1(), layoutV2()]), []);
  assert.deepEqual(layoutHistoryErrors([layoutV2(), layoutV1()]), []);
  const duplicateVersion = { ...layoutV2(), layoutVersion: 1 };
  assert.ok(layoutHistoryErrors([layoutV1(), duplicateVersion]).some(error => /Duplicate layoutVersion 1/.test(error)));
  const sameDate = { ...layoutV2(), effectiveFrom: layoutV1().effectiveFrom };
  assert.ok(layoutHistoryErrors([layoutV1(), sameDate]).some(error => /effectiveFrom must be after/.test(error)));
  const earlierDate = { ...layoutV2(), effectiveFrom: '2025-12-01T00:00:00.000Z' };
  assert.ok(layoutHistoryErrors([layoutV1(), earlierDate]).some(error => /effectiveFrom must be after/.test(error)));
});

test('next version number and guarded save instant never collide', () => {
  assert.equal(nextLayoutVersionNumber([]), 1);
  assert.equal(nextLayoutVersionNumber([layoutV1(), layoutV2()]), 3);
  const now = new Date('2026-03-01T00:00:00.000Z');
  assert.equal(guardedSaveInstant([], now), '2026-03-01T00:00:00.000Z');
  assert.equal(guardedSaveInstant([layoutV2()], now), '2026-03-01T00:00:00.000Z');
  // Clock at/behind the latest version: stamp lands 1ms after it.
  assert.equal(guardedSaveInstant([layoutV2()], new Date(layoutV2().effectiveFrom)), '2026-02-01T00:00:00.001Z');
  assert.equal(guardedSaveInstant([layoutV2()], new Date('2026-01-15T00:00:00.000Z')), '2026-02-01T00:00:00.001Z');
});

test('re-ranging keeps history on the section in effect at the reading hour', () => {
  const history = [layoutV1(), layoutV2()];
  // January: rows 4-20 are "Coolers" with the cooler type.
  assert.deepEqual(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 10), {
    row: 10, layoutVersion: 1, sectionName: 'Coolers', unitTypeId: 'cooler-type',
  });
  // February v2 re-ranged rows 4-20 to "Deep freeze" (freezer type).
  assert.deepEqual(resolveRowSection(history, '2026-02-15T12:00:00.000Z', 10), {
    row: 10, layoutVersion: 2, sectionName: 'Deep freeze', unitTypeId: 'freezer-type',
  });
  assert.equal(resolveRowSection(history, '2026-02-15T12:00:00.000Z', 30)?.sectionName, 'Coolers');
  assert.equal(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 2)?.sectionName, 'Freezers');
});

test('gap rows resolve to null section fields under the effective version', () => {
  const history = [layoutV1(), layoutV2()];
  // Row 45 is in no section in either version; row 30 is a gap only in v1.
  assert.deepEqual(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 45), {
    row: 45, layoutVersion: 1, sectionName: null, unitTypeId: null,
  });
  assert.deepEqual(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 30), {
    row: 30, layoutVersion: 1, sectionName: null, unitTypeId: null,
  });
});

test('effective-date boundaries and unresolved rows resolve to null', () => {
  const history = [layoutV1(), layoutV2()];
  assert.equal(layoutEffectiveAt(history, '2026-02-01T00:00:00.000Z')?.layoutVersion, 2);
  assert.equal(layoutEffectiveAt(history, '2026-01-31T23:59:59.999Z')?.layoutVersion, 1);
  assert.equal(layoutEffectiveAt(history, layoutV1().effectiveFrom)?.layoutVersion, 1);
  assert.equal(layoutEffectiveAt(history, '2025-12-31T00:00:00.000Z'), null);
  assert.equal(layoutEffectiveAt([], '2026-01-15T12:00:00.000Z'), null);
  // Before the first version the whole resolution is null.
  assert.equal(resolveRowSection(history, '2025-01-15T12:00:00.000Z', 10), null);
  assert.equal(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 0), null);
  assert.equal(resolveRowSection(history, '2026-01-15T12:00:00.000Z', 51), null);
  assert.equal(resolveRowSection(history, 'not-a-date', 10), null);
  assert.equal(resolveRowSection(history, new Date('2026-02-15T12:00:00.000Z'), 10)?.sectionName, 'Deep freeze');
});

test('annotateSessionRows freezes section fields and leaves rows unmutated', () => {
  const rows = [
    { number: 2, tempValue: -20 },
    { number: 10, tempValue: 3 },
    { number: 45, tempValue: 3 },
  ];
  const annotated = annotateSessionRows(rows, '2026-01-15T12:00:00.000Z', [layoutV1(), layoutV2()]);
  assert.deepEqual(annotated[0], {
    number: 2, tempValue: -20, sectionName: 'Freezers', unitTypeId: 'freezer-type', layoutVersion: 1,
  });
  assert.equal(annotated[1].sectionName, 'Coolers');
  assert.equal(annotated[1].unitTypeId, 'cooler-type');
  // Gap row: null section fields, but the effective version is known.
  assert.equal(annotated[2].sectionName, null);
  assert.equal(annotated[2].unitTypeId, null);
  assert.equal(annotated[2].layoutVersion, 1);
  assert.deepEqual(Object.keys(rows[0]), ['number', 'tempValue']);
  // Before the first version every annotation field is null.
  const before = annotateSessionRows(rows, '2025-01-15T12:00:00.000Z', [layoutV1()]);
  assert.deepEqual(before.map(row => [row.sectionName, row.unitTypeId, row.layoutVersion]), [
    [null, null, null], [null, null, null], [null, null, null],
  ]);
});

test('groupBySection groups by section with gap rows last', () => {
  const rows = annotateSessionRows(
    [{ number: 45 }, { number: 2 }, { number: 10 }, { number: 3 }],
    '2026-01-15T12:00:00.000Z',
    [layoutV1()],
  );
  const groups = groupBySection(rows);
  assert.deepEqual(groups.map(group => group.sectionName), ['Freezers', 'Coolers', null]);
  assert.deepEqual(groups[0].items.map(item => item.number), [2, 3]);
  assert.deepEqual(groups[1].items.map(item => item.number), [10]);
  assert.deepEqual(groups[2].items.map(item => item.number), [45]);
  assert.deepEqual(groupBySection([]), []);
});
