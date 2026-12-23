import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  PROTOTYPE_DOOR_COUNT,
  PROTOTYPE_END_MS,
  PROTOTYPE_HOUR_MS,
  PROTOTYPE_PRESET_DAYS,
  PROTOTYPE_SEED,
  PROTOTYPE_TOTAL_SLOTS,
  PROTOTYPE_VARIANTS,
  bucketSeries,
  downsamplePoints,
  generateSyntheticDataset,
  heatmapBucketHours,
  isExcursion,
  isPrototypePresetDays,
  overviewBucketHours,
  overviewBuckets,
  rankDoors,
  seriesBounds,
  sliceDataset,
  splitCountedRuns,
  summarizeDoor,
  summarizeSeries,
  temperatureColor,
  type PrototypePoint,
} from './synthetic-data.js';
import { isPrototypePath } from './routing.js';

function point(kind: PrototypePoint['kind'], value: number | null, tMs = Date.UTC(2026, 11, 1)): PrototypePoint {
  return { tMs, hourSlotMs: tMs, value, kind };
}

test('synthetic dataset is deterministic for a seed and differs across seeds', () => {
  const first = generateSyntheticDataset();
  const second = generateSyntheticDataset(PROTOTYPE_SEED);
  assert.equal(first.seed, PROTOTYPE_SEED);
  assert.deepEqual(first, second);

  const other = generateSyntheticDataset(PROTOTYPE_SEED + 1);
  assert.notDeepEqual(
    first.doors[0].temp.slice(0, 24).map(item => [item.kind, item.value]),
    other.doors[0].temp.slice(0, 24).map(item => [item.kind, item.value]),
  );
  assert.throws(() => generateSyntheticDataset(1.5), RangeError);
  assert.throws(() => generateSyntheticDataset(Number.NaN), RangeError);
});

test('synthetic dataset shape: 50 doors, several housings, 90 days hourly ending at the fixed end', () => {
  const dataset = generateSyntheticDataset();
  assert.equal(dataset.doors.length, PROTOTYPE_DOOR_COUNT);
  assert.equal(dataset.totalSlots, PROTOTYPE_TOTAL_SLOTS);
  assert.equal(dataset.endMs, PROTOTYPE_END_MS);
  assert.equal(dataset.endMs - dataset.startMs, PROTOTYPE_TOTAL_SLOTS * PROTOTYPE_HOUR_MS);
  assert.ok(dataset.housings.length >= 3, `expected several housings, got ${dataset.housings.length}`);
  assert.ok(dataset.unitTypes.length >= 2);
  assert.deepEqual(
    dataset.doors.map(doorSlice => doorSlice.door.rowNumber),
    Array.from({ length: 50 }, (_, index) => index + 1),
  );
  assert.equal(new Set(dataset.doors.map(doorSlice => doorSlice.door.doorId)).size, 50);
  for (const housing of dataset.housings) {
    assert.ok(dataset.doors.some(doorSlice => doorSlice.door.housingId === housing.housingId), housing.label);
  }
  for (const doorSlice of dataset.doors) {
    assert.equal(doorSlice.temp.length, PROTOTYPE_TOTAL_SLOTS);
    assert.equal(doorSlice.product.length, PROTOTYPE_TOTAL_SLOTS);
    assert.ok(Number.isFinite(doorSlice.door.thresholdTemp));
    assert.ok(Number.isFinite(doorSlice.door.thresholdProduct));
    for (let index = 1; index < doorSlice.temp.length; index += 1) {
      assert.equal(doorSlice.temp[index].tMs - doorSlice.temp[index - 1].tMs, PROTOTYPE_HOUR_MS);
      assert.equal(doorSlice.temp[index].hourSlotMs, doorSlice.temp[index].tMs);
    }
    assert.equal(doorSlice.temp[0].tMs, dataset.startMs);
    assert.equal(doorSlice.temp[doorSlice.temp.length - 1].tMs + PROTOTYPE_HOUR_MS, dataset.endMs);
  }
});

test('product stays hotter than unit wherever both are counted', () => {
  const dataset = generateSyntheticDataset();
  let pairs = 0;
  for (const doorSlice of dataset.doors) {
    for (let index = 0; index < PROTOTYPE_TOTAL_SLOTS; index += 1) {
      const unit = doorSlice.temp[index];
      const product = doorSlice.product[index];
      if (unit.kind === 'value' && unit.value !== null && product.kind === 'value' && product.value !== null) {
        pairs += 1;
        assert.ok(product.value > unit.value, `door ${doorSlice.door.rowNumber} slot ${index}: product ${product.value} <= unit ${unit.value}`);
      }
    }
  }
  assert.ok(pairs > PROTOTYPE_TOTAL_SLOTS, `expected many counted pairs, got ${pairs}`);
});

test('gaps, empty, voided, and excursions all occur and partition every series', () => {
  const dataset = generateSyntheticDataset();
  const totals = { counted: 0, voided: 0, empty: 0, missing: 0, excursions: 0 };
  for (const doorSlice of dataset.doors) {
    const summary = summarizeDoor(doorSlice);
    for (const fieldSummary of [summary.temp, summary.product]) {
      assert.equal(
        fieldSummary.counted + fieldSummary.voided + fieldSummary.empty + fieldSummary.missing,
        PROTOTYPE_TOTAL_SLOTS,
      );
      totals.counted += fieldSummary.counted;
      totals.voided += fieldSummary.voided;
      totals.empty += fieldSummary.empty;
      totals.missing += fieldSummary.missing;
      totals.excursions += fieldSummary.excursions;
    }
  }
  assert.ok(totals.counted > 0);
  assert.ok(totals.voided > 0, 'expected voided points');
  assert.ok(totals.empty > 0, 'expected empty cells distinct from missing');
  assert.ok(totals.missing > 0, 'expected missed hours');
  assert.ok(totals.excursions > 0, 'expected threshold excursions');
  assert.ok(totals.excursions < 2000, `excursions should be a handful, got ${totals.excursions}`);

  // Each field carries excursions on its own thresholds.
  let tempExcursions = 0;
  let productExcursions = 0;
  for (const doorSlice of dataset.doors) {
    const summary = summarizeDoor(doorSlice);
    tempExcursions += summary.temp.excursions;
    productExcursions += summary.product.excursions;
  }
  assert.ok(tempExcursions > 0);
  assert.ok(productExcursions > 0);
});

test('voided and empty/missing points never count as excursions', () => {
  assert.equal(isExcursion(point('value', 10), 7), true);
  assert.equal(isExcursion(point('value', 7), 7), false);
  assert.equal(isExcursion(point('voided', 99), 7), false);
  assert.equal(isExcursion(point('empty', null), 7), false);
  assert.equal(isExcursion(point('missing', null), 7), false);

  const summary = summarizeSeries([
    point('value', 8),
    point('value', 7),
    point('voided', 50),
    point('empty', null),
    point('missing', null),
  ], 7);
  assert.deepEqual(
    [summary.counted, summary.voided, summary.empty, summary.missing, summary.excursions],
    [2, 1, 1, 1, 1],
  );
  assert.equal(summary.min, 7);
  assert.equal(summary.max, 8);
  assert.equal(summary.mean, 7.5);

  const none = summarizeSeries([point('empty', null), point('missing', null)], 7);
  assert.equal(none.min, null);
  assert.equal(none.max, null);
  assert.equal(none.mean, null);
});

test('presets slice the trailing window and reject unsupported day counts', () => {
  const dataset = generateSyntheticDataset();
  for (const days of PROTOTYPE_PRESET_DAYS) {
    const slice = sliceDataset(dataset, days);
    assert.equal(slice.days, days);
    assert.equal(slice.toMs, dataset.endMs);
    assert.equal(slice.fromMs, dataset.endMs - days * 24 * PROTOTYPE_HOUR_MS);
    assert.equal(slice.doors.length, 50);
    for (const doorSlice of slice.doors) {
      assert.equal(doorSlice.temp.length, days * 24);
      assert.equal(doorSlice.product.length, days * 24);
    }
    // The 90-day preset is the whole dataset, door by door.
    if (days === 90) {
      assert.deepEqual(slice.doors[0].temp, dataset.doors[0].temp);
    }
    // Shorter presets are exact trails of the longer series.
    const trail = slice.doors[3].temp;
    const full = dataset.doors[3].temp;
    assert.deepEqual(trail, full.slice(full.length - trail.length));
  }
  for (const invalid of [0, 2, 91, -7, 1.5, Number.NaN]) {
    assert.throws(() => sliceDataset(dataset, invalid), RangeError, String(invalid));
    assert.equal(isPrototypePresetDays(invalid), false);
  }
  assert.equal(isPrototypePresetDays(14), true);
  assert.equal(heatmapBucketHours(1), 1);
  assert.ok(heatmapBucketHours(90) > heatmapBucketHours(7));
  assert.ok(overviewBucketHours(90) >= overviewBucketHours(1));
});

test('bucketSeries precedence keeps excursions visible and kinds honest', () => {
  const base = Date.UTC(2026, 11, 1);
  const hourly = (offset: number, kind: PrototypePoint['kind'], value: number | null) =>
    point(kind, value, base + offset * PROTOTYPE_HOUR_MS);
  const buckets = bucketSeries([
    hourly(0, 'value', 0), hourly(1, 'value', 10), // excursion wins over value
    hourly(2, 'value', 2), hourly(3, 'voided', 99), // counted wins over voided
    hourly(4, 'voided', 5), hourly(5, 'empty', null), // voided wins over empty
    hourly(6, 'empty', null), hourly(7, 'missing', null), // empty wins over missing
    hourly(8, 'missing', null), hourly(9, 'missing', null),
  ], 7, 2);
  assert.deepEqual(buckets.map(bucket => bucket.kind), ['excursion', 'value', 'voided', 'empty', 'missing']);
  assert.equal(buckets[0].value, 5);
  assert.equal(buckets[0].counted, 2);
  assert.equal(buckets[0].excursions, 1);
  assert.equal(buckets[1].value, 2);
  assert.equal(buckets[2].value, null);
  assert.equal(buckets[0].toMs - buckets[0].fromMs, 2 * PROTOTYPE_HOUR_MS);
  assert.deepEqual(bucketSeries([], 7, 3), []);
  assert.throws(() => bucketSeries([hourly(0, 'value', 1)], 7, 0), RangeError);
  assert.throws(() => bucketSeries([hourly(0, 'value', 1)], 7, 1.5), RangeError);
});

test('overviewBuckets aggregate counted values and excursions across doors', () => {
  const dataset = generateSyntheticDataset();
  const slice = sliceDataset(dataset, 7);
  const buckets = overviewBuckets(slice.doors, 'temp', overviewBucketHours(7));
  assert.equal(buckets.length, Math.ceil((7 * 24) / overviewBucketHours(7)));
  let countedTotal = 0;
  let excursionTotal = 0;
  for (const bucket of buckets) {
    countedTotal += bucket.counted;
    excursionTotal += bucket.excursions;
    if (bucket.counted > 0) {
      assert.ok(bucket.min !== null && bucket.max !== null && bucket.mean !== null);
      assert.ok(bucket.min <= bucket.mean && bucket.mean <= bucket.max);
    } else {
      assert.equal(bucket.min, null);
      assert.equal(bucket.max, null);
      assert.equal(bucket.mean, null);
    }
  }
  const expected = slice.doors.reduce((sum, doorSlice) => sum + summarizeDoor(doorSlice).temp.counted, 0);
  const expectedExcursions = slice.doors.reduce((sum, doorSlice) => sum + summarizeDoor(doorSlice).temp.excursions, 0);
  assert.equal(countedTotal, expected);
  assert.equal(excursionTotal, expectedExcursions);
  assert.deepEqual(overviewBuckets([], 'temp', 1), []);
  assert.throws(() => overviewBuckets(slice.doors, 'temp', 0), RangeError);
  const mismatched = [...slice.doors];
  mismatched[1] = { ...mismatched[1], temp: mismatched[1].temp.slice(1) };
  assert.throws(() => overviewBuckets(mismatched, 'temp', 1), RangeError);
});

test('runs break at non-counted points, bounds keep voided values, downsampling stays bounded', () => {
  const points = [
    point('value', -20), point('value', -19), point('missing', null),
    point('value', -18), point('voided', -30), point('value', -17),
    point('empty', null), point('value', -16),
  ];
  assert.deepEqual(
    splitCountedRuns(points).map(run => run.map(item => item.value)),
    [[-20, -19], [-18], [-17], [-16]],
  );
  assert.deepEqual(seriesBounds(points), { min: -30, max: -16 });
  assert.equal(seriesBounds([point('empty', null), point('missing', null)]), null);
  assert.equal(seriesBounds(), null);

  const long = Array.from({ length: 100 }, (_, index) => point(index % 10 === 9 ? 'missing' : 'value', index % 10 === 9 ? null : index));
  const sampled = downsamplePoints(long, 12);
  assert.ok(sampled.length <= 13, `sampled length ${sampled.length}`);
  assert.equal(sampled[0], long[0]);
  assert.equal(sampled[sampled.length - 1], long[long.length - 1]);
  assert.ok(sampled.every(item => long.includes(item)));
  assert.deepEqual(downsamplePoints(long.slice(0, 5), 12), long.slice(0, 5));
  assert.throws(() => downsamplePoints(long, 1), RangeError);
  assert.throws(() => downsamplePoints(long, 2.5), RangeError);
});

test('temperatureColor maps cold to hot deterministically and clamps out-of-range values', () => {
  assert.equal(temperatureColor(0, 0, 10), temperatureColor(0, 0, 10));
  assert.notEqual(temperatureColor(0, 0, 10), temperatureColor(10, 0, 10));
  assert.equal(temperatureColor(-50, 0, 10), temperatureColor(0, 0, 10));
  assert.equal(temperatureColor(50, 0, 10), temperatureColor(10, 0, 10));
  assert.match(temperatureColor(5, 0, 10), /^rgb\(\d+, \d+, \d+\)$/);
});

test('all five variant notes exist and price implementation against history-graph logic', () => {
  assert.deepEqual(
    PROTOTYPE_VARIANTS.map(variant => variant.id),
    ['heatmap', 'small-multiples', 'overview-detail', 'ranked-overview', 'multi-row-line'],
  );
  for (const variant of PROTOTYPE_VARIANTS) {
    assert.ok(variant.title.length > 0);
    assert.ok(variant.strengths.length > 20, variant.id);
    assert.ok(variant.weaknesses.length > 20, variant.id);
    assert.match(variant.implementationCost, /history-graph\.ts/);
    assert.match(variant.implementationCost, /exact\/hourly|hourly/);
  }
});

test('rankDoors: any crossed door outranks a never-crossed door that ran closer; closest approach breaks clean ties', () => {
  const door = (rowNumber: number, tempValues: number[], thresholds = { temp: 7, product: 9 }) => ({
    door: {
      rowNumber, doorId: `door-${rowNumber}`, label: `D-${rowNumber}`,
      housingId: 'h1', housingLabel: 'H1', unitTypeId: 'fake-chiller',
      thresholdTemp: thresholds.temp, thresholdProduct: thresholds.product,
    },
    temp: tempValues.map((value, index) => point('value', value, Date.UTC(2026, 11, 1) + index * PROTOTYPE_HOUR_MS)),
    product: [],
  });
  const crossedOnce = door(1, [7.1]); // +0.1 over, once
  const alwaysClose = door(2, [6.9, 6.95, 6.99]); // never crossed, closest -0.01
  const farCool = door(3, [0, 1]);
  const ranked = rankDoors([farCool, alwaysClose, crossedOnce]);
  assert.deepEqual(ranked.map(rank => rank.doorSlice.door.rowNumber), [1, 2, 3]);
  assert.equal(ranked[0].crossed, true);
  assert.equal(ranked[0].excursions, 1);
  assert.ok(Math.abs((ranked[0].worstMargin as number) - 0.1) < 1e-9);
  assert.equal(ranked[1].crossed, false);
  assert.ok(Math.abs((ranked[1].worstMargin as number) + 0.01) < 1e-9);
});

test('prototype routing matches only /prototypes and its children', () => {
  assert.equal(isPrototypePath('/prototypes'), true);
  assert.equal(isPrototypePath('/prototypes/'), true);
  assert.equal(isPrototypePath('/prototypes/graphs'), true);
  assert.equal(isPrototypePath('/'), false);
  assert.equal(isPrototypePath('/prototype'), false);
  assert.equal(isPrototypePath('/prototypesx'), false);
  assert.equal(isPrototypePath('/PROTOTYPES'), false);
  assert.equal(isPrototypePath(''), false);
});

test('prototype surface stays isolated from production readings code', () => {
  const page = readFileSync(new URL('./GraphPrototypes.tsx', import.meta.url), 'utf8');
  const data = readFileSync(new URL('./synthetic-data.ts', import.meta.url), 'utf8');
  for (const source of [page, data]) {
    assert.doesNotMatch(source, /from\s+['"][^'"]*readings\//, 'prototype must not import production readings modules');
    assert.doesNotMatch(source, /decryptSession/);
    assert.doesNotMatch(source, /fetch\(/);
  }
  // Fake-data labelling is part of the deliverable, not decoration.
  assert.match(page, /FAKE DATA/);
  assert.match(page, /Not connected to real sessions/);
});
