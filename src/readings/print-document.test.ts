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
  buildPrintDocumentHtml,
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
  version: 1,
  layoutVersion: 1,
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  housings: [{ housingId: 'h1', label: 'Freezer' }],
  doors: [{ doorId: 'door-a', label: 'Door <A>', housingId: 'h1' }],
  rowToDoor: [{ row: 1, doorId: 'door-a' }],
};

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

test('print document renders section names, faded voids and crossed-out empties, and escapes labels', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(!html.includes('housing-band'), 'no full-width housing band rows');
  assert.ok(!html.includes('section-label'), 'no separate section column');
  assert.ok(html.includes('section-name-cell is-named'), 'named section gets an outside bracket cell');
  assert.ok(html.includes('border-left: 3px solid #0f766e'), 'bracket spine and arms are thick teal');
  assert.ok(html.includes('>Section 1</span>'), 'row 1 falls in hardcoded Section 1 (rows 1-3)');
  assert.ok(!html.includes('>Freezer</span>'), 'layout housing name is overridden by hardcoded ranges');
  assert.ok(html.includes('.door-head { text-align: right'), 'Door header right-aligned with the labels');
  assert.ok(html.includes('text-align: right'), 'door labels are right-aligned');
  assert.ok(html.includes('<span>Door</span>'), 'rotated Door header present');
  assert.ok(html.includes('writing-mode: vertical-rl'), 'vertical text styling present');
  assert.ok(html.includes('Door &lt;A&gt;'), 'door label escaped');
  assert.ok(!html.includes('Door <A>'), 'raw door label absent');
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
  assert.ok(html.includes('class="door-col"'), 'door column has a fixed width class');
  assert.ok(html.includes('width:10ch'), 'door column sized to longest label (Door <A> = 8 chars + 2)');
  assert.ok(html.includes('unit = temp'), 'legend present');
  assert.ok(html.includes('crossed-out = empty'), 'legend explains crossed-out empties');
});

test('print document paginates a day at 30 rows per page with repeated headers and an assignee row', () => {
  assert.equal(PRINT_ROWS_PER_PAGE, 30);
  const manyDoors: LayoutVersion = {
    version: 1,
    layoutVersion: 1,
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    housings: [{ housingId: 'h1', label: 'Freezer' }],
    doors: Array.from({ length: 30 }, (_, index) => ({
      doorId: `door-${index + 1}`,
      label: `Door ${index + 1}`,
      housingId: 'h1',
    })),
    rowToDoor: Array.from({ length: 30 }, (_, index) => ({ row: index + 1, doorId: `door-${index + 1}` })),
  };
  const slot = localDayHourSlots(DAY)[12];
  const grids = buildDayGrids([
    // Every door entered, so none are dropped as not-entered rows.
    session('s1', slot, Array.from({ length: 30 }, (_, index) => ({
      number: index + 1,
      temp: [valueAt(-16, slot)],
      product: [] as CellChange[],
    }))),
  ], [manyDoors], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });
  // 30 door rows: the last page reserves 2 row-heights for the
  // assignee row, so pages hold 28 doors + 2 doors and the bracket
  // cell is re-emitted for the Section 3 continuation segment.
  const html = buildPrintDocumentHtml(grids);
  const pages = html.split('<section class="day-page">').slice(1);
  assert.equal(pages.length, 2, 'day splits over two printed pages');
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  assert.equal(count(pages[0], '<tr'), 28 + 2, 'first page: 28 door rows + 2 header rows');
  assert.equal(count(pages[1], '<tr'), 2 + 1 + 2, 'second page: 2 door rows + assignee row + 2 header rows');
  assert.equal(count(pages[0], 'door-label'), 28, 'first page holds 28 doors');
  assert.equal(count(pages[1], 'door-label'), 2, 'second page holds 2 doors (assignee is a separate table)');
  // Hardcoded ranges within rows 1-30: S1 rows1-3 (3), S2 rows4-20 (17),
  // S3 rows21-30 (page0 segment 8, page1 continuation 2).
  assert.ok(html.includes('>Section 1</span>') && html.includes('rowspan="3"'), 'Section 1 spans rows 1-3');
  assert.ok(html.includes('>Section 2</span>') && html.includes('rowspan="17"'), 'Section 2 spans rows 4-20');
  assert.equal(count(html, 'section-name-cell is-named" rowspan="8"'), 1, 'Section 3 first segment spans 8 rows');
  assert.equal(count(html, 'section-name-cell is-named" rowspan="2"'), 1, 'Section 3 continuation spans 2 rows');
  assert.equal(count(html, 'section-name-cell is-named'), 4, 'named bracket cell re-emitted per segment (S3 splits across pages)');
  assert.ok(html.includes('<table class="assignee-table">'), 'assignee sign-off is a separate table');
  assert.ok(html.includes('>Assignee</th>'), 'assignee sign-off row labelled');
  assert.equal(count(html, 'class="assignee-cell"'), 1, 'one empty assignee cell per printed slot');
  assert.ok(html.includes('height: 42px'), 'assignee row is double height');
  assert.equal(count(html, 'class="hour-head"'), 2, 'hour header repeated once per page (single slot)');
  assert.equal(count(html, '<h1>'), 1, 'day title only on the first page');
});

test('print document omits not-entered doors and the unassigned band row', () => {
  const layoutWithOrphan: LayoutVersion = {
    version: 1,
    layoutVersion: 1,
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    housings: [{ housingId: 'h1', label: 'Freezer' }],
    doors: [
      { doorId: 'door-a', label: 'Entered Door', housingId: 'h1' },
      { doorId: 'door-b', label: 'Missing Door', housingId: 'h1' },
      { doorId: 'door-c', label: 'Orphan Door', housingId: 'ghost-housing' },
    ],
    rowToDoor: [
      { row: 1, doorId: 'door-a' },
      { row: 2, doorId: 'door-b' },
      { row: 3, doorId: 'door-c' },
    ],
  };
  const slot = localDayHourSlots(DAY)[12];
  const grids = buildDayGrids([
    session('s1', slot, [
      { number: 1, temp: [valueAt(-16, slot)], product: [] },
      { number: 3, temp: [valueAt(-15, slot)], product: [] },
    ]),
  ], [layoutWithOrphan], { fromDay: DAY, toDay: DAY }, { nowMs: NOW });

  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.includes('Entered Door'), 'entered door renders');
  assert.ok(html.includes('Orphan Door'), 'door without a known housing still renders');
  assert.ok(html.includes('>Section 1</span>'), 'rows 1 and 3 both fall in hardcoded Section 1');
  assert.ok(!html.includes('>Freezer</span>'), 'layout housing name overridden by hardcoded ranges');
  assert.ok(!html.includes('Missing Door'), 'door with nothing entered is omitted');
  assert.ok(!html.includes('Unassigned'), 'no unassigned band row');
  assert.equal(html.split('section-name-cell is-named').length - 1, 1,
    'both rendered doors share the single Section 1 name');
});
