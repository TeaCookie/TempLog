import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildDayGrids,
  dayGridHourLabel,
  type DayGridSessionInput,
} from './day-grid.js';
import {
  PRINT_MAX_HOUR_SLOTS,
  PRINT_ROWS_PER_PAGE,
  SECTION_NAME_MIN_FONT_PT,
  buildPrintDocumentHtml,
  fitSectionName,
  printColumnSelection,
  printHourSlots,
  selectTwoHourColumns,
  type PrintColumn,
} from './print-document.js';
import { localDayHourSlots } from './day-graph.js';
import type { LayoutVersion } from './layouts.js';
import {
  voidKeySet,
  type CellChange,
  type SessionCell,
  type SessionPayload,
} from './voiding.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = '2026-12-07';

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
): DayGridSessionInput {
  const payload: SessionPayload = {
    version: 1,
    hourSlot,
    rows: rows.map(row => ({ number: row.number, temp: cell(row.temp), product: cell(row.product) })),
  };
  return { sessionId, hourSlot, payload, voids };
}

const layout: LayoutVersion = {
  version: 2,
  layoutVersion: 1,
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  unitTypes: [{
    id: 'freezer-type',
    name: 'Freezer type',
    limits: { temp: { min: -25, max: -18 }, product: { min: -25, max: -15 } },
  }],
  sections: [{ name: 'Freezer <A>', fromRow: 1, toRow: 1, unitTypeId: 'freezer-type' }],
};

const printUnitTypes: LayoutVersion['unitTypes'] = layout.unitTypes;

function gridsWithSessions() {
  const slots = localDayHourSlots(DAY);
  const at = (index: number) => slots[index];
  const sessions = [
    session('s1', at(7), [{
      number: 1,
      temp: [valueAt(-16.4, at(7))],
      product: [emptyAt(at(7))],
    }], voidKeySet([{ row: 1, field: 'temp' }])),
    session('s2', at(12), [{
      number: 1,
      temp: [valueAt(-15.2, at(12))],
      product: [valueAt(-13.1, at(12))],
    }]),
    session('s3', at(19), [{
      number: 1,
      temp: [valueAt(-14.8, at(19))],
      product: [emptyAt(at(19))],
    }]),
  ];
  return { slots, grids: buildDayGrids(sessions, [layout], { fromDay: DAY, toDay: DAY }, { nowMs: NOW }) };
}

test('print document compacts a day to its first-to-last session hours with local labels', () => {
  const { slots, grids } = gridsWithSessions();
  assert.equal(grids.length, 1);
  assert.deepEqual(grids[0].sessionHourSlots, [slots[7], slots[12], slots[19]]);
  // 13 compacted slots > 12 fit: first half prints slots 7..18, second the rest.
  assert.equal(printHourSlots(grids[0]).length, PRINT_MAX_HOUR_SLOTS);
  assert.deepEqual(printHourSlots(grids[0], 'second'), [slots[19]]);

  const firstHtml = buildPrintDocumentHtml(grids);
  assert.ok(firstHtml.includes(`>${dayGridHourLabel(slots[7])}<`), 'first active hour labelled locally');
  assert.ok(!firstHtml.includes(`>${dayGridHourLabel(slots[19])}<`), '13th slot waits for the second half');
  assert.ok(!firstHtml.includes(`>${dayGridHourLabel(slots[6])}<`), 'hour before first session excluded');
  assert.ok(!firstHtml.includes(`>${dayGridHourLabel(slots[20])}<`), 'hour after last session excluded');

  const secondHtml = buildPrintDocumentHtml(grids, { hourHalf: 'second' });
  assert.ok(secondHtml.includes(`>${dayGridHourLabel(slots[19])}<`), 'second half prints the remaining slot');
  assert.ok(!secondHtml.includes(`>${dayGridHourLabel(slots[7])}<`), 'second half excludes the first slots');
});

test('print hour halves split at the fit capacity with a whole-range fallback', () => {
  const hourSlots = Array.from({ length: 24 }, (_, index) =>
    new Date(Date.UTC(2026, 11, 7, index)).toISOString());
  const grid = {
    day: DAY,
    layoutVersion: null,
    hourSlots,
    sessionHourSlots: hourSlots.slice(4, 20), // 16 recorded slots
    sections: [],
  };
  assert.equal(PRINT_MAX_HOUR_SLOTS, 12);
  assert.deepEqual(printHourSlots(grid, 'first'), hourSlots.slice(4, 16));
  assert.deepEqual(printHourSlots(grid, 'second'), hourSlots.slice(16, 20));

  const shortGrid = { ...grid, sessionHourSlots: hourSlots.slice(4, 12) };
  assert.deepEqual(printHourSlots(shortGrid, 'second'), hourSlots.slice(4, 12),
    'second half falls back to the whole range when it fits');
});

test('print document is standalone with tight print styling and theme colours', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.match(html, /@page \{ size: Letter landscape;/);
  assert.ok(html.includes('font-size: 11pt'), 'text kept at 11pt');
  assert.ok(html.includes('#0f766e'), 'unit teal present');
  assert.ok(html.includes('#92400e'), 'product amber present');
  assert.ok(html.includes('window.print()'), 'auto-opens the print dialog');
  assert.ok(html.includes('<title>TempLog readings — 2026-12-07</title>'));
  assert.ok(!/https?:\/\//.test(html), 'no external assets');
});

test('print document forces exact background colours so PDF keeps voided grey (#189)', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.includes('-webkit-print-color-adjust: exact;'), 'webkit-prefixed exact colour adjustment present');
  assert.ok(html.includes('print-color-adjust: exact;'), 'standard exact colour adjustment present');
  // Browsers strip backgrounds in print/PDF unless exact is set:
  // each background-carrying rule must opt in, not just .is-voided.
  for (const [selector, pattern] of [
    ['.hour-head', /\.hour-head \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.sub-temp', /\.sub-temp \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.sub-product', /\.sub-product \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.row-label', /\.row-label \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.is-voided', /\.is-voided \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
  ] as const) {
    assert.match(html, pattern, `${selector} keeps its background in PDF output`);
  }
  assert.ok(html.includes('background-color: #bfc9d4'), 'voided grey unchanged');
});

test('print document renders section names, faded voids, vertical-dash empties and em-dash missing cells, and escapes labels', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(!html.includes('housing-band'), 'no full-width housing band rows');
  assert.ok(!html.includes('section-label'), 'no separate section column');
  assert.ok(html.includes('section-name-cell is-named'), 'named section gets an outside bracket cell');
  assert.ok(html.includes('border-left: 3px solid #0f766e'), 'bracket spine and arms are thick teal');
  // One-row segment (21px minus padding): the name cannot fit even
  // at the 6pt floor, so it truncates instead of overflowing (#186).
  assert.ok(html.includes('font-size:6pt">Fr…</span>'), 'over-long name on a one-row segment truncates at 6pt');
  assert.ok(!html.includes('Freezer &lt;A&gt;</span>'), 'truncated name is not printed whole');
  assert.ok(!html.includes('<span>Freezer <A></span>'), 'raw section name absent');
  assert.ok(html.includes('.row-head { text-align: right'), 'Row header right-aligned with the labels');
  assert.ok(html.includes('text-align: right'), 'row labels are right-aligned');
  assert.ok(html.includes('<span>Row</span>'), 'rotated Row header present');
  assert.ok(html.includes('writing-mode: vertical-rl'), 'vertical text styling present');
  assert.ok(html.includes('<th class="row-label" scope="row">1</th>'), 'row number label renders');
  assert.ok(html.includes('is-voided'), 'voided styling present');
  assert.ok(html.includes('background-color: #bfc9d4'), 'voided cells get a grey background');
  assert.ok(!html.includes('line-through'), 'voids are not crossed out');
  assert.ok(!html.includes('†'), 'no voided dagger suffix in print');
  assert.ok(html.includes('-16.4'), 'voided number still prints');
  assert.ok(html.includes('is-empty'), 'empty styling present');
  assert.ok(html.includes('>|</td>'), 'recorded empty prints a vertical dash');
  assert.ok(html.includes('.is-empty { color: #c3ccd4; }'), 'vertical dash takes the not-recorded grey');
  assert.ok(html.indexOf('.cell-product {') < html.indexOf('.is-empty { color:'), 'empty grey is declared after the field colours so it wins');
  assert.ok(!html.includes('linear-gradient'), 'no crossed-out X any more');
  assert.ok(html.includes('<td class="cell cell-temp is-missing">—</td>'), 'not-recorded cells print an em dash');
  assert.ok(!html.includes('>E<'), 'no E marker in print');
  assert.ok(!html.includes('>Housing<'), 'no housing column header');
  assert.ok(!html.includes('Initials'), 'no initials row in print');
  assert.ok(html.includes('class="row-col"'), 'row column has a fixed width class');
  assert.ok(html.includes('width:6ch'), 'row column sized to longest label ("1" = 1 char, min 6ch)');
  assert.ok(!html.includes('unit = temp'), 'legend drops the unit/prod clause (#200)');
  assert.ok(html.includes('<div class="day-head">'), 'day header wraps title and legend');
  assert.match(html, /\.legend \{[^}]*text-align: right/, 'legend sits top-right (#200)');
  assert.match(html, /\.legend \{[^}]*white-space: nowrap/, 'legend fits on the title line');
  const legendGap = String.fromCharCode(160).repeat(3);
  assert.ok(html.includes(`| = empty${legendGap}— = not recorded${legendGap}grey cell = voided`), 'legend is the one-line mark key, wide gaps, = signs');
  assert.ok(!html.includes(':empty'), 'legend drops colon separators');
  assert.ok(!html.includes('cell:voided'), 'legend drops colon separators');
  assert.ok(!html.includes('crossed-out'), 'legend says nothing about cross-outs or the new marks');
  assert.ok(!html.includes('recorded but skipped in print'), 'legend drops the skipped-hour explanation');
  assert.ok(!html.includes('gap over 3 hours'), 'legend drops the late-gap explanation');
});

test('print document paginates a day at 30 rows per page with repeated headers and an assignee row', () => {
  assert.equal(PRINT_ROWS_PER_PAGE, 30);
  const manyRows: LayoutVersion = {
    version: 2,
    layoutVersion: 1,
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    unitTypes: printUnitTypes,
    sections: [{ name: 'Freezer', fromRow: 1, toRow: 30, unitTypeId: 'freezer-type' }],
  };
  const slot = localDayHourSlots(DAY)[12];
  const grids = buildDayGrids([
    // Every door entered, so none are dropped as not-entered rows.
    session('s1', slot, Array.from({ length: 30 }, (_, index) => ({
      number: index + 1,
      temp: [valueAt(-16, slot)],
      product: [] as CellChange[],
    }))),
  ], [manyRows], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });
  // 30 grid rows under one layout section: the last page reserves 2
  // row-heights for the assignee row, so pages hold 28 rows + 2
  // rows and the bracket cell is re-emitted for the continuation.
  const html = buildPrintDocumentHtml(grids);
  const pages = html.split('<section class="day-page">').slice(1);
  assert.equal(pages.length, 2, 'day splits over two printed pages');
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  assert.equal(count(pages[0], '<tr'), 28 + 2, 'first page: 28 grid rows + 2 header rows');
  assert.equal(count(pages[1], '<tr'), 2 + 1 + 2, 'second page: 2 grid rows + assignee row + 2 header rows');
  assert.equal(count(pages[0], 'row-label'), 28, 'first page holds 28 rows');
  assert.equal(count(pages[1], 'row-label'), 2, 'second page holds 2 rows (assignee is a separate table)');
  // One layout section spans all 30 rows: page segments of 28 and 2.
  assert.ok(html.includes('>Freezer</span>') && html.includes('rowspan="28"'), 'layout section spans the first page segment');
  assert.equal(count(html, 'section-name-cell is-named" rowspan="2"'), 1, 'continuation segment spans 2 rows');
  assert.equal(count(html, 'section-name-cell is-named'), 2, 'named bracket cell re-emitted per segment');
  assert.ok(html.includes('<table class="assignee-table">'), 'assignee sign-off is a separate table');
  assert.ok(html.includes('>Assignee</th>'), 'assignee sign-off row labelled');
  assert.equal(count(html, 'class="assignee-cell"'), 1, 'one empty assignee cell per printed slot');
  assert.ok(html.includes('height: 42px'), 'assignee row is double height');
  assert.equal(count(html, 'class="hour-head"'), 2, 'hour header repeated once per page (single slot)');
  assert.equal(count(html, '<h1>'), 1, 'day title only on the first page');
});

test('print document omits not-entered rows, keeps gap rows unnamed, and shows no unassigned band', () => {
  const layoutWithGap: LayoutVersion = {
    version: 2,
    layoutVersion: 1,
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    unitTypes: printUnitTypes,
    sections: [{ name: 'Freezer', fromRow: 1, toRow: 2, unitTypeId: 'freezer-type' }],
  };
  const slot = localDayHourSlots(DAY)[12];
  const grids = buildDayGrids([
    session('s1', slot, [
      { number: 1, temp: [valueAt(-16, slot)], product: [] },
      // Row 3 has entered data but sits outside every section.
      { number: 3, temp: [valueAt(-15, slot)], product: [] },
    ]),
  ], [layoutWithGap], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });

  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.includes('<th class="row-label" scope="row">1</th>'), 'entered section row renders');
  assert.ok(html.includes('<th class="row-label" scope="row">3</th>'), 'gap row with data still renders (not dropped)');
  assert.ok(html.includes('font-size:6pt">Fr…</span>'),
    'layout section name renders truncated to its one-row segment (#186)');
  assert.ok(!html.includes('<th class="row-label" scope="row">2</th>'), 'row with nothing entered is omitted');
  assert.ok(!html.includes('Unassigned'), 'no unassigned band row');
  assert.equal(html.split('section-name-cell is-named').length - 1, 1,
    'only the Freezer segment is named (gap segment stays unnamed)');
});

function gridsWithSectionName(name: string, rowCount: number) {
  const namedLayout: LayoutVersion = {
    version: 2,
    layoutVersion: 1,
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    unitTypes: printUnitTypes,
    sections: [{ name, fromRow: 1, toRow: rowCount, unitTypeId: 'freezer-type' }],
  };
  const slot = localDayHourSlots(DAY)[12];
  return buildDayGrids([
    session('s1', slot, Array.from({ length: rowCount }, (_, index) => ({
      number: index + 1,
      temp: [valueAt(-16, slot)],
      product: [] as CellChange[],
    }))),
  ], [namedLayout], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });
}

test('fitSectionName leaves short names at the normal size (#186)', () => {
  assert.deepEqual(fitSectionName('Freezer', 5), { text: 'Freezer', fontSizePt: 11 });
  assert.deepEqual(fitSectionName('', 1), { text: '', fontSizePt: 11 });
});

test('fitSectionName shrinks a long name to fit its segment, floor 6pt (#186)', () => {
  assert.equal(SECTION_NAME_MIN_FONT_PT, 6);
  const shrunk = fitSectionName('ABCDEFGHIJKLMNOPQR', 5);
  assert.equal(shrunk.text, 'ABCDEFGHIJKLMNOPQR', 'name still fits whole once shrunk');
  assert.ok(shrunk.fontSizePt < 11 && shrunk.fontSizePt >= SECTION_NAME_MIN_FONT_PT,
    'font shrinks below normal but not under the floor');
  assert.equal(shrunk.fontSizePt, 7);
});

test('fitSectionName truncates at 6pt when the name still does not fit (#186)', () => {
  const truncated = fitSectionName('A'.repeat(40), 2);
  assert.equal(truncated.fontSizePt, SECTION_NAME_MIN_FONT_PT);
  assert.equal(truncated.text, 'AAAAAA…');
  assert.ok(truncated.text.endsWith('…'), 'truncation is marked with an ellipsis');
});

test('print document emits shrunk/truncated section names per segment (#186)', () => {
  const shortHtml = buildPrintDocumentHtml(gridsWithSectionName('Freezer', 5));
  assert.ok(shortHtml.includes('<span>Freezer</span>'), 'short name unchanged at normal size');
  assert.ok(!shortHtml.includes('style="font-size:'), 'no shrink style on a fitting name');

  const shrunkHtml = buildPrintDocumentHtml(gridsWithSectionName('ABCDEFGHIJKLMNOPQR', 5));
  assert.ok(shrunkHtml.includes('rowspan="5"'), 'segment spans its five rows');
  assert.ok(shrunkHtml.includes('style="font-size:7pt">ABCDEFGHIJKLMNOPQR</span>'),
    'long name shrinks to fit the five-row segment');

  const longName = 'A'.repeat(40);
  const truncatedHtml = buildPrintDocumentHtml(gridsWithSectionName(longName, 2));
  assert.ok(truncatedHtml.includes('style="font-size:6pt">AAAAAA…</span>'),
    'name that cannot fit at 6pt truncates on a two-row segment');
  assert.ok(!truncatedHtml.includes(longName), 'full over-long name never prints');

  // The same name fits the 28-row first page at full size but
  // truncates on the 2-row continuation segment: fit is per segment.
  const paginatedHtml = buildPrintDocumentHtml(gridsWithSectionName('ABCDEFGHIJKLMNOPQR', 30));
  assert.ok(paginatedHtml.includes('<span>ABCDEFGHIJKLMNOPQR</span>'),
    'first-page segment keeps the full name at normal size');
  assert.ok(paginatedHtml.includes('style="font-size:6pt">ABCDEF…</span>'),
    'continuation segment truncates the same name');
});

// --- 2 hr mode (#200): greedy ≤2h thinning over recorded slots ---

const utcAt = (hour: number) => new Date(Date.UTC(2026, 11, 7, hour)).toISOString();

function shownSlots(columns: readonly PrintColumn[]): string[] {
  return columns.flatMap(column => (column.kind === 'slot' ? [column.slot] : []));
}

function skippedBySlot(columns: readonly PrintColumn[]): Map<string, string[]> {
  const skipped = new Map<string, string[]>();
  for (const column of columns) {
    if (column.kind === 'slot' && column.skippedBefore) {
      skipped.set(column.slot, column.skippedBefore.skippedSlots);
    }
  }
  return skipped;
}

test('2 hr mode follows the reporter example (greedy farthest-first, #200)', () => {
  const recorded = [1, 2, 3, 4, 6, 8, 10, 11, 12, 13, 15, 17].map(utcAt);
  const selection = selectTwoHourColumns(recorded);
  assert.equal(selection.cutOffCount, 0);
  assert.deepEqual(shownSlots(selection.columns), [1, 3, 4, 6, 8, 10, 12, 13, 15, 17].map(utcAt));
  const skipped = skippedBySlot(selection.columns);
  assert.deepEqual(skipped.get(utcAt(3)), [utcAt(2)], '2 skipped before 3');
  assert.deepEqual(skipped.get(utcAt(12)), [utcAt(11)], '11 skipped before 12 (farthest-first tie-break)');
  assert.equal(skipped.size, 2, 'only 2 and 11 are recorded-but-skipped');
});

test('2 hr mode prints a pure every-other-hour day intact within 12 columns (#200)', () => {
  const recorded = Array.from({ length: 12 }, (_, index) => utcAt(index * 2));
  const selection = selectTwoHourColumns(recorded);
  assert.deepEqual(shownSlots(selection.columns), recorded,
    'every recorded slot shown, no unrecorded intervening columns');
  assert.equal(selection.columns.length, 12);
  assert.equal(selection.cutOffCount, 0);
  assert.equal(skippedBySlot(selection.columns).size, 0, 'nothing recorded is skipped');
  assert.ok(selection.columns.every(column => column.kind === 'slot'), 'no late-gap columns');

  const grid = {
    day: DAY, layoutVersion: null,
    hourSlots: Array.from({ length: 24 }, (_, index) => utcAt(index)),
    sessionHourSlots: recorded, sections: [],
  };
  assert.deepEqual(printHourSlots(grid, 'twoHour'), recorded);
  assert.deepEqual(printColumnSelection(grid, 'twoHour').columns,
    recorded.map(slot => ({ kind: 'slot' as const, slot })));
});

test('2 hr mode keeps the every-other-hour stretch when parity aligns (#200)', () => {
  // Hourly 6..10 AM, then every other hour at 12, 2, 4, 6 PM.
  const recorded = [6, 7, 8, 9, 10, 12, 14, 16, 18].map(utcAt);
  const selection = selectTwoHourColumns(recorded);
  assert.deepEqual(shownSlots(selection.columns), [6, 8, 10, 12, 14, 16, 18].map(utcAt));
  const skipped = skippedBySlot(selection.columns);
  assert.deepEqual(skipped.get(utcAt(8)), [utcAt(7)]);
  assert.deepEqual(skipped.get(utcAt(10)), [utcAt(9)]);
});

test('2 hr mode keeps the every-other-hour stretch when parity flips (#200)', () => {
  // Hourly 6..9 AM, then every other hour at 11 AM, 1, 3, 5 PM: the
  // 9 AM slot bridges the flip, so 11/13/15/17 all print.
  const recorded = [6, 7, 8, 9, 11, 13, 15, 17].map(utcAt);
  const selection = selectTwoHourColumns(recorded);
  assert.deepEqual(shownSlots(selection.columns), [6, 8, 9, 11, 13, 15, 17].map(utcAt));
  for (const hour of [11, 13, 15, 17]) {
    assert.ok(shownSlots(selection.columns).includes(utcAt(hour)),
      `every-other-hour ${hour} prints despite flipped parity`);
  }
  const skipped = skippedBySlot(selection.columns);
  assert.deepEqual(skipped.get(utcAt(8)), [utcAt(7)]);
  assert.equal(skipped.size, 1, 'only 7 is skipped');
});

test('2 hr mode thins a purely hourly day and annotates every skip (#200)', () => {
  const recorded = Array.from({ length: 15 }, (_, index) => utcAt(index));
  const selection = selectTwoHourColumns(recorded);
  assert.deepEqual(shownSlots(selection.columns),
    [0, 2, 4, 6, 8, 10, 12, 14].map(utcAt), '15 hourly slots thin to 8 shown');
  const skipped = skippedBySlot(selection.columns);
  assert.equal(skipped.size, 7, 'every skipped odd hour is annotated, none silent');
  for (const [slot, skippedSlots] of skipped) {
    assert.equal(skippedSlots.length, 1);
    const annotation = selection.columns.find(
      (column): column is Extract<PrintColumn, { kind: 'slot' }> =>
        column.kind === 'slot' && column.slot === slot);
    assert.equal(annotation?.skippedBefore?.label, dayGridHourLabel(skippedSlots[0]));
  }
});

test('2 hr mode resets the anchor after a >2h gap; >3h gaps add one late column (#200)', () => {
  // Exactly 3h gap: new segment (anchor resets), no late column.
  const threeHour = selectTwoHourColumns([6, 8, 11, 13].map(utcAt));
  assert.deepEqual(threeHour.columns.map(column => column.kind),
    ['slot', 'slot', 'slot', 'slot'], '3h gap resets without a late column');
  assert.deepEqual(shownSlots(threeHour.columns), [6, 8, 11, 13].map(utcAt));

  // 4h gap: one blank-headed late column between the segments.
  const fourHour = selectTwoHourColumns([6, 8, 12, 14].map(utcAt));
  assert.deepEqual(fourHour.columns.map(column => column.kind),
    ['slot', 'slot', 'lateGap', 'slot', 'slot'], '4h gap inserts one late column');
  assert.deepEqual(shownSlots(fourHour.columns), [6, 8, 12, 14].map(utcAt));

  // One late column per gap regardless of length.
  const longGap = selectTwoHourColumns([utcAt(6), utcAt(20)]);
  assert.deepEqual(longGap.columns.map(column => column.kind), ['slot', 'lateGap', 'slot']);

  // The anchor really resets: the post-gap hourly stretch pairs from
  // its own first slot (11, 13 shown; 12 skipped), not from 6.
  const reset = selectTwoHourColumns([6, 7, 11, 12, 13].map(utcAt));
  assert.deepEqual(shownSlots(reset.columns).filter(slot => slot >= utcAt(11)),
    [utcAt(11), utcAt(13)]);
  assert.deepEqual(skippedBySlot(reset.columns).get(utcAt(13)), [utcAt(12)]);
});

test('2 hr mode annotates DST transitions as DST on elapsed-time steps (#200)', () => {
  const recorded = Array.from({ length: 6 }, (_, index) => utcAt(index));
  const transitionMs = Date.parse(utcAt(2));
  // Spring-forward shape: UTC offset drops by an hour at the switch.
  const spring = selectTwoHourColumns(recorded, {
    timezoneOffsetMinutesAt: ms => (ms < transitionMs ? 300 : 240),
  });
  const springSkipped = spring.columns.filter(
    (column): column is Extract<PrintColumn, { kind: 'slot' }> =>
      column.kind === 'slot' && Boolean(column.skippedBefore));
  assert.equal(springSkipped[0].skippedBefore?.label, 'DST',
    'boundary spanning spring-forward reads DST, not the hour');
  assert.deepEqual(springSkipped[0].skippedBefore?.skippedSlots, [utcAt(1)]);
  assert.equal(springSkipped[1].skippedBefore?.label, dayGridHourLabel(utcAt(3)),
    'later boundaries keep the skipped hour label');

  // Fall-back shape: UTC offset rises by an hour at the switch.
  const fall = selectTwoHourColumns(recorded, {
    timezoneOffsetMinutesAt: ms => (ms < transitionMs ? 240 : 300),
  });
  const fallFirst = fall.columns.find(
    (column): column is Extract<PrintColumn, { kind: 'slot' }> =>
      column.kind === 'slot' && column.slot === utcAt(2));
  assert.equal(fallFirst?.skippedBefore?.label, 'DST',
    'boundary spanning fall-back reads DST');

  // Steps still use elapsed time: hourly instants 1h apart thin to
  // every other instant even across the fictional clock change, and
  // the segment's last slot (5) is always kept.
  assert.deepEqual(shownSlots(spring.columns), [0, 2, 4, 5].map(utcAt));
});

test('2 hr mode cuts columns past 12 and counts them (#200)', () => {
  // 24 hourly slots thin to 13 shown (0,2,…,22,23): the 13th is cut.
  const recorded = Array.from({ length: 24 }, (_, index) => utcAt(index));
  const selection = selectTwoHourColumns(recorded);
  assert.equal(selection.columns.length, PRINT_MAX_HOUR_SLOTS);
  assert.equal(selection.cutOffCount, 1);
  assert.deepEqual(shownSlots(selection.columns),
    Array.from({ length: 12 }, (_, index) => utcAt(index * 2)));
});

function gridsAtLocalIndices(indices: number[]) {
  const slots = localDayHourSlots(DAY);
  const sessions = indices.map(index => session(`s${index}`, slots[index], [{
    number: 1,
    temp: [valueAt(-20 - index, slots[index])],
    product: [emptyAt(slots[index])],
  }]));
  return {
    slots,
    grids: buildDayGrids(sessions, [layout], { fromDay: DAY, toDay: DAY }, { nowMs: NOW }),
  };
}

test('2 hr mode print annotates skipped hours above a thick divider and hides their values (#200)', () => {
  const { slots, grids } = gridsAtLocalIndices([6, 7, 8, 9, 11, 13, 15, 17]);
  const html = buildPrintDocumentHtml(grids, { hourHalf: 'twoHour' });
  const skippedLabel = dayGridHourLabel(slots[7]);
  assert.ok(html.includes(`<td class="skip-annotation" colspan="2">${skippedLabel}</td>`),
    'skipped 7 AM hour floats above the header');
  assert.ok(html.includes('.is-skip-boundary { border-left: 3px solid #1d2939 !important; }'),
    'divider at the skip boundary is thickened');
  assert.equal(html.split('hour-head is-skip-boundary').length - 1, 1,
    'thick divider only in the hour row (the 3:00|5:00 row)');
  assert.ok(html.includes(`hour-head is-skip-boundary" colspan="2">${dayGridHourLabel(slots[8])}</th>`),
    'thick divider on the hour cell after the skip');
  assert.ok(!html.includes('class="skip-annotation is-skip-boundary"'),
    'annotation cell itself carries no thick divider');
  assert.ok(html.includes('<td class="cell cell-temp is-value">-28</td>'),
    'body cell in the boundary column carries no thick divider');
  assert.ok(html.includes('.skip-annotation-row + tr th { border-top: none; }'),
    'no horizontal line under the skipped-time labels');
  assert.ok(!html.includes('>-27<'), 'skipped slot value (-27) does not print');
  assert.ok(html.includes('>-26<'), 'shown slot value (-26) prints');
  assert.ok(!html.includes('cut off past column'), 'no cut-off notice within 12 columns');

  const firstHtml = buildPrintDocumentHtml(grids, { hourHalf: 'first' });
  assert.ok(!firstHtml.includes('<tr class="skip-annotation-row">'), 'first mode has no annotation row');
});

test('2 hr mode print renders a >3h gap as one blank-headed blank column (#200)', () => {
  const { grids } = gridsAtLocalIndices([6, 8, 13, 15]);
  const html = buildPrintDocumentHtml(grids, { hourHalf: 'twoHour' });
  assert.ok(html.includes('<th class="hour-head is-late-gap" colspan="2"></th>'),
    'late-gap column header is blank');
  assert.ok(html.includes('<td class="cell cell-temp is-missing"></td><td class="cell cell-product is-missing"></td>'),
    'late-gap cells are blank');
  assert.ok(!html.includes('linear-gradient'), 'late-gap cells carry no cross-out');
  assert.equal(html.split('is-late-gap').length - 1, 1, 'exactly one late-gap column');

  // A 3h gap resets the segment without a late column.
  const threeHourHtml = buildPrintDocumentHtml(
    gridsAtLocalIndices([6, 8, 11, 13]).grids, { hourHalf: 'twoHour' });
  assert.ok(!threeHourHtml.includes('is-late-gap'), '3h gap gets no late column');
});

test('2 hr mode print cuts past column 12 with a visible notice (#200)', () => {
  const indices = Array.from({ length: 24 }, (_, index) => index);
  const { slots, grids } = gridsAtLocalIndices(indices);
  const html = buildPrintDocumentHtml(grids, { hourHalf: 'twoHour' });
  assert.match(html, /class="cutoff-notice">1 column cut off past column 12/,
    'printout visibly says a column was cut off');
  assert.equal(html.split('class="hour-head').length - 1, 12, 'only 12 columns print');
  assert.ok(html.includes(`>${dayGridHourLabel(slots[22])}<`), '12th shown slot prints');
  assert.ok(!html.includes(`>${dayGridHourLabel(slots[23])}<`), '13th shown slot is cut off');
});

test('2 hr mode print fits a pure every-other-hour day with no marks (#200)', () => {
  const indices = Array.from({ length: 12 }, (_, index) => index * 2);
  const { grids } = gridsAtLocalIndices(indices);
  const html = buildPrintDocumentHtml(grids, { hourHalf: 'twoHour' });
  assert.equal(html.split('class="hour-head').length - 1, 12, 'all 12 recorded slots print');
  assert.ok(!html.includes('<tr class="skip-annotation-row">'), 'no skipped hours to annotate');
  assert.ok(!html.includes('is-late-gap'), 'no late gaps');
  assert.ok(!html.includes('<p class="cutoff-notice">'), 'nothing cut off');
});
