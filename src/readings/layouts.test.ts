import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  annotateSessionRows,
  assertValidLayoutVersion,
  createDoorId,
  createHousingId,
  groupByHousing,
  layoutEffectiveAt,
  layoutHistoryErrors,
  layoutVersionErrors,
  resolveRowDoor,
  type LayoutVersion,
} from './layouts.js';

const housingNorth = 'housing-north';
const housingSouth = 'housing-south';
const doorA = 'door-cooler-a';
const doorB = 'door-freezer-b';
const doorC = 'door-cooler-c';

function layoutV1(): LayoutVersion {
  return {
    version: 1,
    layoutVersion: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    housings: [
      { housingId: housingNorth, label: 'North bank' },
      { housingId: housingSouth, label: 'South bank' },
    ],
    doors: [
      { doorId: doorA, label: 'Cooler A', housingId: housingNorth },
      { doorId: doorB, label: 'Freezer B', housingId: housingNorth },
      { doorId: doorC, label: 'Cooler C', housingId: housingSouth },
    ],
    rowToDoor: [
      { row: 1, doorId: doorA },
      { row: 2, doorId: doorB },
      { row: 3, doorId: doorC },
    ],
  };
}

/** Renumbering: door A moves row 1 -> 5, door B takes row 1, same permanent IDs. */
function layoutV2(): LayoutVersion {
  return {
    version: 1,
    layoutVersion: 2,
    effectiveFrom: '2026-02-01T00:00:00.000Z',
    housings: [
      { housingId: housingNorth, label: 'North bank' },
      { housingId: housingSouth, label: 'South bank' },
    ],
    doors: [
      { doorId: doorA, label: 'Cooler A', housingId: housingNorth },
      { doorId: doorB, label: 'Freezer B', housingId: housingNorth },
      { doorId: doorC, label: 'Cooler C', housingId: housingSouth },
    ],
    rowToDoor: [
      { row: 5, doorId: doorA },
      { row: 1, doorId: doorB },
      { row: 3, doorId: doorC },
    ],
  };
}

test('a well-formed layout version passes validation, including unitTypeId seam', () => {
  assert.deepEqual(layoutVersionErrors(layoutV1()), []);
  assert.doesNotThrow(() => assertValidLayoutVersion(layoutV1()));
  const withType = layoutV1();
  withType.doors[0] = { ...withType.doors[0], unitTypeId: 'chiller' };
  assert.deepEqual(layoutVersionErrors(withType), []);
});

test('validation rejects duplicate IDs, unknown references and bad rows', () => {
  const cases: Array<[string, (layout: LayoutVersion) => void, RegExp]> = [
    ['duplicate housing', layout => { layout.housings.push({ housingId: housingNorth, label: 'Again' }); }, /Duplicate housingId/],
    ['duplicate door', layout => { layout.doors.push({ doorId: doorA, label: 'Again', housingId: housingNorth }); }, /Duplicate doorId/],
    ['door with unknown housing', layout => { layout.doors[0] = { ...layout.doors[0], housingId: 'nope' }; }, /known housing/],
    ['mapping to unknown door', layout => { layout.rowToDoor[0] = { row: 1, doorId: 'nope' }; }, /known door/],
    ['duplicate row', layout => { layout.rowToDoor.push({ row: 1, doorId: doorC }); }, /mapped more than once/],
    ['door on two rows', layout => { layout.rowToDoor.push({ row: 9, doorId: doorA }); }, /more than one row/],
    ['row zero', layout => { layout.rowToDoor[0] = { row: 0, doorId: doorA }; }, /between 1 and 50/],
    ['row 51', layout => { layout.rowToDoor[0] = { row: 51, doorId: doorA }; }, /between 1 and 50/],
    ['blank door id', layout => { layout.doors[0] = { ...layout.doors[0], doorId: ' ' }; }, /doorId/],
    ['blank label', layout => { layout.doors[0] = { ...layout.doors[0], label: '' }; }, /label/],
    ['blank unitTypeId', layout => { layout.doors[0] = { ...layout.doors[0], unitTypeId: '' }; }, /unitTypeId/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const layout = layoutV1();
    mutate(layout);
    const errors = layoutVersionErrors(layout);
    assert.ok(errors.some(error => pattern.test(error)), `${name}: expected errors matching ${pattern}, got ${errors.join('; ')}`);
    assert.throws(() => assertValidLayoutVersion(layout), pattern, name);
  }
  assert.ok(layoutVersionErrors(null).length > 0);
  assert.ok(layoutVersionErrors({ ...layoutV1(), version: 2 }).some(error => /version must be 1/.test(error)));
  assert.ok(layoutVersionErrors({ ...layoutV1(), effectiveFrom: 'not-a-date' }).some(error => /effectiveFrom/.test(error)));
  assert.ok(layoutVersionErrors({ ...layoutV1(), layoutVersion: 0 }).some(error => /layoutVersion/.test(error)));
});

test('history validation requires increasing versions and effective dates', () => {
  assert.deepEqual(layoutHistoryErrors([layoutV1(), layoutV2()]), []);
  // Input order does not matter; ordering is by layoutVersion.
  assert.deepEqual(layoutHistoryErrors([layoutV2(), layoutV1()]), []);
  const duplicateVersion = { ...layoutV2(), layoutVersion: 1 };
  assert.ok(layoutHistoryErrors([layoutV1(), duplicateVersion]).some(error => /Duplicate layoutVersion 1/.test(error)));
  const sameDate = { ...layoutV2(), effectiveFrom: layoutV1().effectiveFrom };
  assert.ok(layoutHistoryErrors([layoutV1(), sameDate]).some(error => /effectiveFrom must be after/.test(error)));
  const earlierDate = { ...layoutV2(), effectiveFrom: '2025-12-01T00:00:00.000Z' };
  assert.ok(layoutHistoryErrors([layoutV1(), earlierDate]).some(error => /effectiveFrom must be after/.test(error)));
});

test('renumbering keeps history on the correct permanent door', () => {
  const history = [layoutV1(), layoutV2()];
  // January: row 1 is door A (north), row 3 is door C (south).
  assert.deepEqual(resolveRowDoor(history, '2026-01-15T12:00:00.000Z', 1), {
    row: 1, doorId: doorA, housingId: housingNorth,
    doorLabel: 'Cooler A', housingLabel: 'North bank', unitTypeId: null, layoutVersion: 1,
  });
  // February after renumbering: row 1 is now door B, door A moved to row 5.
  assert.equal(resolveRowDoor(history, '2026-02-15T12:00:00.000Z', 1)?.doorId, doorB);
  assert.equal(resolveRowDoor(history, '2026-02-15T12:00:00.000Z', 5)?.doorId, doorA);
  assert.equal(resolveRowDoor(history, '2026-02-15T12:00:00.000Z', 5)?.housingId, housingNorth);
  // Door C never moved.
  assert.equal(resolveRowDoor(history, '2026-01-15T12:00:00.000Z', 3)?.doorId, doorC);
  assert.equal(resolveRowDoor(history, '2026-02-15T12:00:00.000Z', 3)?.doorId, doorC);
});

test('effective-date boundaries and unresolved rows resolve to null', () => {
  const history = [layoutV1(), layoutV2()];
  // Exactly at effectiveFrom the new version applies; before it, the old one.
  assert.equal(layoutEffectiveAt(history, '2026-02-01T00:00:00.000Z')?.layoutVersion, 2);
  assert.equal(layoutEffectiveAt(history, '2026-01-31T23:59:59.999Z')?.layoutVersion, 1);
  assert.equal(layoutEffectiveAt(history, layoutV1().effectiveFrom)?.layoutVersion, 1);
  // Before the first version, unmapped rows, and invalid inputs.
  assert.equal(layoutEffectiveAt(history, '2025-12-31T00:00:00.000Z'), null);
  assert.equal(layoutEffectiveAt([], '2026-01-15T12:00:00.000Z'), null);
  assert.equal(resolveRowDoor(history, '2025-01-15T12:00:00.000Z', 1), null);
  assert.equal(resolveRowDoor(history, '2026-01-15T12:00:00.000Z', 4), null);
  assert.equal(resolveRowDoor(history, '2026-01-15T12:00:00.000Z', 0), null);
  assert.equal(resolveRowDoor(history, '2026-01-15T12:00:00.000Z', 51), null);
  assert.equal(resolveRowDoor(history, 'not-a-date', 1), null);
  // Date objects are accepted as instants too.
  assert.equal(resolveRowDoor(history, new Date('2026-02-15T12:00:00.000Z'), 5)?.doorId, doorA);
});

test('annotateSessionRows freezes doorId/housingId fields and leaves rows unmutated', () => {
  const rows = [
    { number: 1, tempValue: -16.4 },
    { number: 2, tempValue: 2.1 },
    { number: 4, tempValue: 3.0 },
  ];
  const annotated = annotateSessionRows(rows, '2026-01-15T12:00:00.000Z', [layoutV1(), layoutV2()]);
  assert.deepEqual(annotated[0], {
    number: 1, tempValue: -16.4, doorId: doorA, housingId: housingNorth,
    doorLabel: 'Cooler A', housingLabel: 'North bank', unitTypeId: null, layoutVersion: 1,
  });
  assert.equal(annotated[1].doorId, doorB);
  assert.equal(annotated[2].doorId, null);
  assert.equal(annotated[2].housingId, null);
  assert.equal(annotated[2].layoutVersion, null);
  assert.deepEqual(Object.keys(rows[0]), ['number', 'tempValue']);
});

test('groupByHousing groups doors by housing with unresolved rows last', () => {
  const rows = annotateSessionRows(
    [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }],
    '2026-01-15T12:00:00.000Z',
    [layoutV1()],
  );
  const groups = groupByHousing(rows);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map(group => group.housingLabel), ['North bank', 'South bank', null]);
  assert.deepEqual(groups[0].items.map(item => item.doorId), [doorA, doorB]);
  assert.deepEqual(groups[1].items.map(item => item.doorId), [doorC]);
  assert.deepEqual(groups[2].items.map(item => item.number), [4]);
  assert.equal(groups[2].housingId, null);
  assert.deepEqual(groupByHousing([]), []);
});

test('generated housing and door IDs are unique UUIDs', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  assert.match(createDoorId(), uuid);
  assert.match(createHousingId(), uuid);
  assert.notEqual(createDoorId(), createDoorId());
  assert.notEqual(createHousingId(), createDoorId());
});
