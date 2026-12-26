import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  HOUR_MS,
  MAX_HOURLY_SLOTS,
  buildRowSeries,
  clampHistoryRange,
  dateRangeToMs,
  decryptInChunks,
  formatUtcDateInput,
  historyRetentionStartMs,
  historySessionsPath,
  parseUtcDateInput,
  rankRowSeries,
  seriesValueBounds,
  splitCountedRuns,
  unitLimitLabelSide,
  type FieldSeries,
  type GraphPoint,
  type GraphSession,
} from './history-graph.js';
import { voidKeySet, type SessionCell, type SessionPayload } from './voiding.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');

function valueCell(value: number, recordedAt: string): SessionCell {
  return { state: 'value', value, history: [{ state: 'value', value, recordedAt }] };
}

function emptyCell(recordedAt: string): SessionCell {
  return { state: 'empty', history: [{ state: 'empty', recordedAt }] };
}

function notRecordedCell(): SessionCell {
  return { state: 'not-recorded', history: [] };
}

function payloadFor(hourSlot: string, cells: Map<number, { temp?: SessionCell; product?: SessionCell }>): SessionPayload {
  return {
    version: 1,
    hourSlot,
    rows: Array.from({ length: 50 }, (_, index) => {
      const override = cells.get(index + 1);
      return {
        number: index + 1,
        temp: override?.temp ?? notRecordedCell(),
        product: override?.product ?? notRecordedCell(),
      };
    }),
  };
}

function graphSession(hourSlot: string, payload: SessionPayload, voidedCells: Array<[number, 'temp' | 'product']> = []): GraphSession {
  return {
    hourSlot,
    payload,
    voids: voidKeySet(voidedCells.map(([row, field]) => ({ row, field }))),
  };
}

test('rankRowSeries: a row that crossed once outranks a row that ran closer but never crossed', () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
  const sessions = [
    graphSession('2026-12-01T00:00:00.000Z', payloadFor('2026-12-01T00:00:00.000Z', new Map([
      [1, { temp: valueCell(7.1, at(0)) }],
      [2, { temp: valueCell(6.9, at(0)) }],
      [3, { temp: valueCell(0, at(0)) }],
    ]))),
    graphSession('2026-12-01T01:00:00.000Z', payloadFor('2026-12-01T01:00:00.000Z', new Map([
      [2, { temp: valueCell(6.99, at(1)) }],
      [3, { temp: valueCell(1, at(1)) }],
    ]))),
  ];
  const allSeries = [1, 2, 3].map(row => buildRowSeries(sessions, row, 'exact'));
  const ranked = rankRowSeries(allSeries, (rowNumber, field) => (
    field === 'temp' && (rowNumber === 1 || rowNumber === 2) ? 7 : null
  ));
  assert.deepEqual(ranked.map(rank => rank.rowNumber), [1, 2, 3]);
  assert.equal(ranked[0].crossed, true);
  assert.equal(ranked[0].excursions, 1);
  assert.ok(Math.abs((ranked[0].worstMargin as number) - 0.1) < 1e-9);
  assert.equal(ranked[1].crossed, false);
  assert.ok(Math.abs((ranked[1].worstMargin as number) + 0.01) < 1e-9);
  assert.equal(ranked[2].worstMargin, null);
  assert.equal(ranked[2].span, 1);
});

test('rankRowSeries: with no limits anywhere, rows rank by biggest min-to-max swing', () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
  const sessions = [
    graphSession('2026-12-01T00:00:00.000Z', payloadFor('2026-12-01T00:00:00.000Z', new Map([
      [1, { temp: valueCell(0, at(0)) }],
      [2, { temp: valueCell(5, at(0)) }],
      [3, { temp: valueCell(0, at(0)) }],
    ]))),
    graphSession('2026-12-01T01:00:00.000Z', payloadFor('2026-12-01T01:00:00.000Z', new Map([
      [1, { temp: valueCell(10, at(1)) }],
      [2, { temp: valueCell(6, at(1)) }],
      [3, { temp: valueCell(9, at(1)) }],
    ]))),
  ];
  const allSeries = [3, 2, 1].map(row => buildRowSeries(sessions, row, 'exact'));
  const ranked = rankRowSeries(allSeries, () => null);
  assert.deepEqual(ranked.map(rank => rank.rowNumber), [1, 3, 2]);
  assert.deepEqual(ranked.map(rank => rank.span), [10, 9, 1]);
});

test('history ranges clamp to the 90-day retention window', () => {
  const cutoff = historyRetentionStartMs(NOW);
  assert.equal(new Date(cutoff).toISOString(), '2026-09-11T12:00:00.000Z');

  const wide = clampHistoryRange(NOW - 200 * 24 * HOUR_MS, NOW + 24 * HOUR_MS, NOW);
  assert.equal(wide.fromMs, cutoff);
  assert.equal(wide.toMs, NOW);
  assert.equal(wide.clamped, true);

  const inside = clampHistoryRange(cutoff + 3 * 24 * HOUR_MS, NOW - 24 * HOUR_MS, NOW);
  assert.equal(inside.fromMs, cutoff + 3 * 24 * HOUR_MS);
  assert.equal(inside.toMs, NOW - 24 * HOUR_MS);
  assert.equal(inside.clamped, false);

  // Bounds snap outward to whole hours so edge slots are included.
  const unaligned = clampHistoryRange(Date.parse('2026-12-09T12:34:56.000Z'), Date.parse('2026-12-10T01:15:00.000Z'), NOW);
  assert.equal(unaligned.fromMs, Date.parse('2026-12-09T12:00:00.000Z'));
  assert.equal(unaligned.toMs, Date.parse('2026-12-10T02:00:00.000Z'));
});

test('date inputs parse as real UTC dates and ranges are half-open', () => {
  assert.equal(parseUtcDateInput('2026-12-07'), Date.UTC(2026, 11, 7));
  assert.equal(parseUtcDateInput('2026-02-30'), null);
  assert.equal(parseUtcDateInput('2026-13-01'), null);
  assert.equal(parseUtcDateInput('07/12/2026'), null);
  assert.equal(parseUtcDateInput(''), null);
  assert.equal(formatUtcDateInput(Date.UTC(2026, 11, 7)), '2026-12-07');

  const oneDay = dateRangeToMs('2026-12-07', '2026-12-07');
  assert.deepEqual(oneDay, { fromMs: Date.UTC(2026, 11, 7), toMs: Date.UTC(2026, 11, 8) });
  assert.equal(dateRangeToMs('2026-12-08', '2026-12-07'), null);
  assert.equal(dateRangeToMs('2026-12-07', 'nope'), null);
});

test('history fetch path carries the clamped range and wrap filter', () => {
  const path = historySessionsPath({ fromMs: NOW - 24 * HOUR_MS, toMs: NOW }, 'manager-a');
  const url = new URL(path, 'http://localhost');
  assert.equal(url.pathname, '/api/sessions');
  assert.equal(url.searchParams.get('from'), new Date(NOW - 24 * HOUR_MS).toISOString());
  assert.equal(url.searchParams.get('to'), new Date(NOW).toISOString());
  assert.equal(url.searchParams.get('managerIdentityId'), 'manager-a');
  assert.equal(historySessionsPath({ fromMs: NOW, toMs: NOW }).includes('managerIdentityId'), false);
});

function twoRecorderSessions(): GraphSession[] {
  const slotA = '2026-12-07T10:00:00.000Z';
  const recorder1 = graphSession(slotA, payloadFor(slotA, new Map([
    [1, { temp: valueCell(-10, '2026-12-07T10:05:00.000Z'), product: emptyCell('2026-12-07T10:05:00.000Z') }],
    [2, { temp: valueCell(99, '2026-12-07T10:05:00.000Z') }],
  ])));
  const recorder2 = graphSession(slotA, payloadFor(slotA, new Map([
    [1, { temp: valueCell(-11, '2026-12-07T10:20:00.000Z') }],
  ])));
  const slotC = '2026-12-07T12:00:00.000Z';
  const voidedSlot = graphSession(slotC, payloadFor(slotC, new Map([
    [1, { temp: valueCell(-9, '2026-12-07T12:05:00.000Z') }],
  ])), [[1, 'temp']]);
  return [recorder1, recorder2, voidedSlot];
}

const SLOT_RANGE = { fromMs: Date.parse('2026-12-07T10:00:00.000Z'), toMs: Date.parse('2026-12-07T13:00:00.000Z') };

test('hourly view shows the latest reading per hour, gaps, empty distinct from missed, voided excluded', () => {
  const series = buildRowSeries(twoRecorderSessions(), 1, 'hourly', SLOT_RANGE);

  // 10:00 latest across recorders is -11; 11:00 has no session (gap);
  // 12:00 is voided, so kept as a faded point but never counted.
  assert.deepEqual(series.temp.points.map(point => [point.kind, point.value]), [
    ['value', -11],
    ['missing', null],
    ['voided', -9],
  ]);
  assert.equal(series.temp.counted, 1);
  assert.equal(series.temp.voided, 1);
  assert.equal(series.temp.missing, 1);
  assert.equal(series.temp.empty, 0);

  // Product was explicitly empty at 10:00 and missed afterwards: distinct kinds.
  assert.deepEqual(series.product.points.map(point => point.kind), ['empty', 'missing', 'missing']);
  assert.equal(series.product.empty, 1);
  assert.equal(series.product.missing, 2);
  assert.equal(series.product.counted, 0);
});

test('exact view shows every reading from both recorders and every correction', () => {
  const slotA = '2026-12-07T10:00:00.000Z';
  const corrected: SessionCell = {
    state: 'value',
    value: -10.5,
    history: [
      { state: 'value', value: -10, recordedAt: '2026-12-07T10:05:00.000Z' },
      { state: 'value', value: -10.5, recordedAt: '2026-12-07T10:06:00.000Z' },
    ],
  };
  const sessions = [
    graphSession(slotA, payloadFor(slotA, new Map([
      [1, { temp: corrected }],
      [2, { temp: valueCell(99, '2026-12-07T10:05:00.000Z') }],
    ]))),
    graphSession(slotA, payloadFor(slotA, new Map([
      [1, { temp: valueCell(-11, '2026-12-07T10:20:00.000Z') }],
    ])), [[1, 'temp']]),
  ];

  const row1 = buildRowSeries(sessions, 1, 'exact');
  assert.deepEqual(row1.temp.points.map(point => [point.value, point.kind]), [
    [-10, 'value'],
    [-10.5, 'value'],
    [-11, 'voided'],
  ]);
  assert.equal(row1.temp.counted, 2);
  assert.equal(row1.temp.voided, 1);
  assert.equal(row1.temp.missing, 0);

  const row2 = buildRowSeries(sessions, 2, 'exact');
  assert.equal(row2.temp.counted, 1);
  assert.equal(row2.temp.points[0].value, 99);
});

test('restoring a voided cell returns its reading to the hourly line', () => {
  const sessions = twoRecorderSessions();
  const voided = buildRowSeries(sessions, 1, 'hourly', SLOT_RANGE);
  assert.equal(voided.temp.counted, 1);

  const restoredSessions = sessions.map(session => (
    session.hourSlot === '2026-12-07T12:00:00.000Z'
      ? { ...session, voids: new Set<string>() }
      : session
  ));
  const restored = buildRowSeries(restoredSessions, 1, 'hourly', SLOT_RANGE);
  assert.equal(restored.temp.counted, 2);
  assert.equal(restored.temp.voided, 0);
  assert.deepEqual(restored.temp.points[2].kind, 'value');
});

test('runs break at gaps, empties, and voided points; bounds ignore nulls but keep voided values', () => {
  const point = (hour: number, kind: GraphPoint['kind'], value: number | null): GraphPoint => ({
    tMs: Date.parse(`2026-12-07T${String(hour).padStart(2, '0')}:00:00.000Z`),
    hourSlotMs: Date.parse(`2026-12-07T${String(hour).padStart(2, '0')}:00:00.000Z`),
    kind,
    value,
  });
  const points = [
    point(10, 'value', -20),
    point(11, 'value', -19),
    point(12, 'missing', null),
    point(13, 'value', -18),
    point(14, 'voided', -30),
    point(15, 'value', -17),
    point(16, 'empty', null),
    point(17, 'value', -16),
  ];
  const runs = splitCountedRuns(points);
  assert.deepEqual(runs.map(run => run.map(item => item.value)), [[-20, -19], [-18], [-17], [-16]]);

  const series = buildRowSeries(twoRecorderSessions(), 1, 'hourly', SLOT_RANGE);
  // Counted bounds only: the voided -9 must not extend the max.
  assert.deepEqual(seriesValueBounds(series.temp, series.product), { min: -11, max: -11 });
  assert.equal(seriesValueBounds(buildRowSeries([], 1, 'hourly', SLOT_RANGE).temp), null);
});

test('seriesValueBounds falls back to voided bounds when nothing is counted', () => {
  const voidedOnly: FieldSeries = {
    field: 'temp',
    points: [{ tMs: 0, hourSlotMs: 0, value: 16.4, kind: 'voided' }],
    counted: 0,
    voided: 1,
    empty: 0,
    missing: 0,
  };
  assert.deepEqual(seriesValueBounds(voidedOnly), { min: 16.4, max: 16.4 });
});

test('invalid rows are rejected', () => {
  for (const row of [0, 51, 1.5, Number.NaN]) {
    assert.throws(() => buildRowSeries([], row, 'hourly'), RangeError, String(row));
  }
});

test('decryption runs in chunks, yields between them, reports progress, and keeps going after failures', async () => {
  const items = Array.from({ length: 50 }, (_, index) => index);
  let active = 0;
  let maxActive = 0;
  let yields = 0;
  const progress: Array<[number, number]> = [];
  const results = await decryptInChunks(items, async item => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active -= 1;
    if (item === 13) throw new Error('cannot decrypt');
    return item * 2;
  }, {
    chunkSize: 10,
    yieldControl: async () => { yields += 1; },
    onProgress: (done, total) => progress.push([done, total]),
  });

  assert.equal(results.length, 50);
  assert.equal(results[0], 0);
  assert.equal(results[13], null);
  assert.equal(results[49], 98);
  assert.ok(maxActive <= 10, `concurrency ${maxActive} exceeded chunk size`);
  assert.ok(maxActive >= 2, 'chunk decryption should overlap within a chunk');
  assert.equal(yields, 4);
  assert.deepEqual(progress, [[10, 50], [20, 50], [30, 50], [40, 50], [50, 50]]);

  const emptyProgress: Array<[number, number]> = [];
  assert.deepEqual(await decryptInChunks([], async () => 1, { onProgress: (done, total) => emptyProgress.push([done, total]) }), []);
  assert.deepEqual(emptyProgress, []);
});

test('a full 90-day sample builds hourly and exact series without exceeding slot bounds', () => {
  const range = clampHistoryRange(NOW - 200 * 24 * HOUR_MS, NOW + 24 * HOUR_MS, NOW);
  const totalSlots = Math.round((range.toMs - range.fromMs) / HOUR_MS);
  assert.equal(totalSlots, 90 * 24);
  assert.ok(totalSlots <= MAX_HOURLY_SLOTS);

  const sessions: GraphSession[] = [];
  let gaps = 0;
  let voidedSlots = 0;
  for (let slot = 0; slot < totalSlots; slot += 1) {
    if (slot % 10 === 9) { gaps += 1; continue; }
    const slotMs = range.fromMs + slot * HOUR_MS;
    const hourSlot = new Date(slotMs).toISOString();
    const recordedAt = new Date(slotMs + 5 * 60 * 1000).toISOString();
    const isVoidedSlot = slot % 500 === 0;
    if (isVoidedSlot) voidedSlots += 1;
    sessions.push(graphSession(hourSlot, payloadFor(hourSlot, new Map([
      [3, {
        temp: valueCell(-18 + (slot % 7), recordedAt),
        product: slot % 5 === 0 ? emptyCell(recordedAt) : valueCell(-4 + (slot % 3), recordedAt),
      }],
    ])), isVoidedSlot ? [[3, 'temp'] as [number, 'temp']] : []));
  }

  const hourly = buildRowSeries(sessions, 3, 'hourly', range);
  assert.equal(hourly.temp.points.length, totalSlots);
  assert.equal(hourly.temp.missing, gaps);
  assert.equal(hourly.temp.voided, voidedSlots);
  assert.equal(hourly.temp.counted, totalSlots - gaps - voidedSlots);
  assert.equal(hourly.temp.counted + hourly.temp.voided + hourly.temp.empty + hourly.temp.missing, totalSlots);
  assert.equal(hourly.product.missing, gaps);
  assert.ok(hourly.product.empty > 0);
  assert.equal(hourly.product.counted + hourly.product.voided + hourly.product.empty + hourly.product.missing, totalSlots);

  const exact = buildRowSeries(sessions, 3, 'exact');
  assert.equal(exact.temp.counted, totalSlots - gaps - voidedSlots);
  assert.equal(exact.temp.voided, voidedSlots);
  assert.equal(exact.product.empty, hourly.product.empty);
});

test('History mini charts draw no per-point excursion dots; limits, counts, detail shading, and legend stay honest', () => {
  const source = readFileSync(new URL('./HistoryGraph.tsx', import.meta.url), 'utf8');
  const miniStart = source.indexOf('function HistoryMiniChart');
  const detailStart = source.indexOf('function HistoryDetailChart');
  assert.ok(miniStart >= 0 && detailStart > miniStart, 'mini and detail chart components located');
  const mini = source.slice(miniStart, detailStart);

  // #185: no red per-point excursion dots on the mini (sparkline) charts.
  assert.doesNotMatch(mini, /excursionDots/, 'mini chart must not build per-point excursion dots');
  assert.doesNotMatch(mini, /-exc-/, 'mini chart must not render excursion-dot circles');
  assert.doesNotMatch(mini, /fill=\{THRESHOLD_COLOR\}/, 'mini chart must not fill dots with the threshold colour');

  // Dashed upper-limit lines and faded voided dots stay on the mini charts.
  assert.match(mini, /thresholds\.tempMax !== null/);
  assert.match(mini, /thresholds\.productMax !== null/);
  assert.match(mini, /strokeDasharray="2 3"/);
  assert.match(mini, /voidedDots/);

  // Detail chart keeps its red above-limit shading.
  const detail = source.slice(detailStart);
  assert.match(detail, /aboveThresholdAreas/);
  assert.match(detail, /fill=\{THRESHOLD_COLOR\}/);

  // Excursion counts stay in the ranked/card text.
  assert.match(source, /points above limit/);
  assert.match(source, /\$\{rank\.excursions\} over/);

  // The legend describes the detail chart shading; it must not claim
  // red excursion dots (which the mini charts no longer draw).
  const legendStart = source.indexOf('history-legend');
  assert.ok(legendStart >= 0, 'chart legend located');
  const legend = source.slice(legendStart, legendStart + 800);
  assert.doesNotMatch(legend, /red dot/i, 'legend must not claim red excursion dots');
  assert.match(legend, /red shading is above the limit/);
});

test('unitLimitLabelSide: unit label moves left only when it would overlap the product label', () => {
  // Close or equal chart Y positions overlap at the right edge.
  assert.equal(unitLimitLabelSide(100, 108), 'left');
  assert.equal(unitLimitLabelSide(108, 100), 'left');
  assert.equal(unitLimitLabelSide(100, 100), 'left');
  assert.equal(unitLimitLabelSide(100, 113), 'left');
  // Apart, or either label absent, the unit label stays on the right.
  assert.equal(unitLimitLabelSide(100, 114), 'right');
  assert.equal(unitLimitLabelSide(100, 130), 'right');
  assert.equal(unitLimitLabelSide(null, 100), 'right');
  assert.equal(unitLimitLabelSide(100, null), 'right');
  assert.equal(unitLimitLabelSide(null, null), 'right');

  // The detail chart wires the placement into its threshold labels.
  const source = readFileSync(new URL('./HistoryGraph.tsx', import.meta.url), 'utf8');
  const detail = source.slice(source.indexOf('function HistoryDetailChart'));
  assert.match(detail, /unitLimitLabelSide\(/);
});
