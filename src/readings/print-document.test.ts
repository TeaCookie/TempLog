import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildDayGrids,
  dayGridHourLabel,
  type DayGridSessionInput,
} from './day-grid.js';
import { buildPrintDocumentHtml, printHourSlots } from './print-document.js';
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
  assert.equal(printHourSlots(grids[0]).length, 13);

  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.includes(`>${dayGridHourLabel(slots[7])}<`), 'first active hour labelled locally');
  assert.ok(html.includes(`>${dayGridHourLabel(slots[19])}<`), 'last active hour labelled locally');
  assert.ok(!html.includes(`>${dayGridHourLabel(slots[6])}<`), 'hour before first session excluded');
  assert.ok(!html.includes(`>${dayGridHourLabel(slots[20])}<`), 'hour after last session excluded');
});

test('print document is standalone with tight print styling and theme colours', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.match(html, /@page \{ size: Letter landscape;/);
  assert.ok(html.includes('#0f766e'), 'unit teal present');
  assert.ok(html.includes('#92400e'), 'product amber present');
  assert.ok(html.includes('window.print()'), 'auto-opens the print dialog');
  assert.ok(html.includes('<title>TempLog readings — 2026-12-07</title>'));
  assert.ok(!/https?:\/\//.test(html), 'no external assets');
});

test('print document renders housing bands, markers, initials row and escapes labels', () => {
  const { grids } = gridsWithSessions();
  const html = buildPrintDocumentHtml(grids);
  assert.ok(html.includes('housing-band'), 'housing band row present');
  assert.ok(html.includes('Freezer'), 'housing label present');
  assert.ok(html.includes('Door &lt;A&gt;'), 'door label escaped');
  assert.ok(!html.includes('Door <A>'), 'raw door label absent');
  assert.ok(html.includes('is-voided'), 'voided styling present');
  assert.ok(html.includes('†'), 'voided dagger present');
  assert.ok(html.includes('is-empty'), 'empty styling present');
  assert.ok(html.includes('>E<'), 'empty marker present');
  assert.ok(html.includes('Initials'), 'initials row present');
  assert.ok(html.includes('unit = temp'), 'legend present');
});
