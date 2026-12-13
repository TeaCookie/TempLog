import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cellKey,
  isCountedValue,
  isVoided,
  summarizeSession,
  voidKeySet,
  withVoidState,
  type SessionPayload,
} from './voiding.js';

function payloadWith(tempValues: Array<number | 'empty' | null>): SessionPayload {
  const rows = Array.from({ length: 50 }, (_, index) => {
    const temp = tempValues[index];
    const tempCell = temp === null || temp === undefined
      ? { state: 'not-recorded' as const, history: [] }
      : temp === 'empty'
        ? { state: 'empty' as const, history: [{ state: 'empty' as const, recordedAt: '2026-12-07T12:00:00.000Z' }] }
        : { state: 'value' as const, value: temp, history: [{ state: 'value' as const, value: temp, recordedAt: '2026-12-07T12:00:00.000Z' }] };
    return {
      number: index + 1,
      temp: tempCell,
      product: { state: 'not-recorded' as const, history: [] },
    };
  });
  return { version: 1, hourSlot: '2026-12-07T12:00:00.000Z', rows };
}

test('voided values are excluded from summaries and restored values count again', () => {
  const payload = payloadWith([10, 20, 30]);
  const voids = voidKeySet([{ row: 2, field: 'temp' }]);
  assert.equal(isVoided(voids, 2, 'temp'), true);
  assert.equal(isVoided(voids, 1, 'temp'), false);

  const excluded = summarizeSession(payload, voids);
  assert.equal(excluded.temp.counted, 2);
  assert.equal(excluded.temp.voidedValues, 1);
  assert.equal(excluded.temp.average, 20);

  const restored = summarizeSession(payload, new Set<string>());
  assert.equal(restored.temp.counted, 3);
  assert.equal(restored.temp.voidedValues, 0);
  assert.equal(restored.temp.average, 20);

  const onlyVoided = summarizeSession(payload, voidKeySet([
    { row: 1, field: 'temp' }, { row: 2, field: 'temp' }, { row: 3, field: 'temp' },
  ]));
  assert.equal(onlyVoided.temp.counted, 0);
  assert.equal(onlyVoided.temp.average, null);
});

test('a delayed reading arriving after voiding displays as void at the presentation join', () => {
  // Annotation exists before the reading value is present in the payload.
  const voids = voidKeySet([{ row: 3, field: 'temp' }]);
  const delayed = payloadWith([null, null, 42]);
  const annotated = withVoidState(delayed, voids);
  const cell = annotated[2].temp;
  assert.equal(cell.state, 'value');
  assert.equal(cell.value, 42);
  assert.equal(cell.voided, true);
  assert.equal(cell.counted, false);
  assert.equal(isCountedValue(cell, cell.voided), false);

  // Restoring the annotation immediately un-voids the same payload cell.
  const restored = withVoidState(delayed, new Set<string>());
  assert.equal(restored[2].temp.voided, false);
  assert.equal(restored[2].temp.counted, true);
  assert.equal(summarizeSession(delayed, new Set<string>()).temp.average, 42);
});

test('voidKeySet honors restored annotations and summarize ignores empty and missing cells', () => {
  const payload = payloadWith(['empty', 5]);
  const voids = voidKeySet([
    { row: 2, field: 'temp', voided: true },
    { row: 2, field: 'temp', voided: false },
    { row: 1, field: 'temp' },
  ]);
  assert.equal(voids.has(cellKey(2, 'temp')), false);
  assert.equal(voids.has(cellKey(1, 'temp')), true);
  // Order matters both ways: a later voided entry re-voids the cell.
  const reVoided = voidKeySet([
    { row: 2, field: 'temp', voided: false },
    { row: 2, field: 'temp', voided: true },
  ]);
  assert.equal(isVoided(reVoided, 2, 'temp'), true);
  const summary = summarizeSession(payload, voids);
  assert.equal(summary.temp.counted, 1);
  assert.equal(summary.temp.voidedValues, 0);
  assert.equal(summary.temp.empty, 1);
  assert.equal(summary.temp.average, 5);
});
