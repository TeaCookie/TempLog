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
  printHourSlots,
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
    ['.is-empty', /\.is-empty \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.is-voided', /\.is-voided \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
    ['.is-empty.is-voided', /\.is-empty\.is-voided \{[^}]*-webkit-print-color-adjust: exact; print-color-adjust: exact; \}/],
  ] as const) {
    assert.match(html, pattern, `${selector} keeps its background in PDF output`);
  }
  assert.ok(html.includes('background-color: #bfc9d4'), 'voided grey unchanged');
});

test('print document renders section names, faded voids and crossed-out empties, and escapes labels', () => {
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
  assert.ok(html.includes('linear-gradient'), 'empty cells are crossed out with gradients');
  assert.ok(!html.includes('>E<'), 'no E marker in print');
  assert.ok(!html.includes('>Housing<'), 'no housing column header');
  assert.ok(!html.includes('Initials'), 'no initials row in print');
  assert.ok(html.includes('class="row-col"'), 'row column has a fixed width class');
  assert.ok(html.includes('width:6ch'), 'row column sized to longest label ("1" = 1 char, min 6ch)');
  assert.ok(html.includes('unit = temp'), 'legend present');
  assert.ok(html.includes('crossed-out = empty'), 'legend explains crossed-out empties');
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
