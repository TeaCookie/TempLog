import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chainSerial, keyboardMovement } from './reading-entry.js';

test('keyboardMovement maps arrow keys to row and field deltas', () => {
  assert.deepEqual(keyboardMovement('ArrowUp'), [-1, 0]);
  assert.deepEqual(keyboardMovement('ArrowDown'), [1, 0]);
  assert.deepEqual(keyboardMovement('ArrowLeft'), [0, -1]);
  assert.deepEqual(keyboardMovement('ArrowRight'), [0, 1]);
});

test('keyboardMovement returns null for non-arrow keys', () => {
  assert.equal(keyboardMovement('Enter'), null);
  assert.equal(keyboardMovement('a'), null);
  assert.equal(keyboardMovement(''), null);
  assert.equal(keyboardMovement('arrowup'), null);
  assert.equal(keyboardMovement('ArrowUp '), null);
});

test('chainSerial runs saves one at a time in queued order', async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = chainSerial(Promise.resolve(), async () => {
    await firstGate;
    order.push('first');
    return 'first-result';
  });
  const second = chainSerial(first, async () => {
    order.push('second');
    return 'second-result';
  });
  // The second save must not start while the first is still running.
  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseFirst();
  assert.equal(await first, 'first-result');
  assert.equal(await second, 'second-result');
  assert.deepEqual(order, ['first', 'second']);
});

test('chainSerial still runs the next save after a rejection', async () => {
  const running: string[] = [];
  const failed = chainSerial(Promise.resolve(), async () => {
    running.push('failed');
    throw new Error('save failed');
  });
  const next = chainSerial(failed, async () => {
    running.push('next');
    return 'recovered';
  });
  await assert.rejects(failed, /save failed/);
  assert.equal(await next, 'recovered');
  assert.deepEqual(running, ['failed', 'next']);
});
