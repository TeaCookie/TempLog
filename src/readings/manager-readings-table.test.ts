import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectionRectangle, shouldStartCellDrag } from './manager-readings-table.js';

test('drag selection includes both endpoints and every cell in the rectangle', () => {
  assert.deepEqual(selectionRectangle({ row: 2, column: 3 }, { row: 4, column: 5 }), [
    { row: 2, column: 3 }, { row: 2, column: 4 }, { row: 2, column: 5 },
    { row: 3, column: 3 }, { row: 3, column: 4 }, { row: 3, column: 5 },
    { row: 4, column: 3 }, { row: 4, column: 4 }, { row: 4, column: 5 },
  ]);
});

test('drag selection is direction-independent', () => {
  assert.deepEqual(
    selectionRectangle({ row: 4, column: 5 }, { row: 2, column: 3 }),
    selectionRectangle({ row: 2, column: 3 }, { row: 4, column: 5 }),
  );
});

test('small pointer movement remains a click; intentional movement starts a drag', () => {
  assert.equal(shouldStartCellDrag(10, 10, 13, 14), false);
  assert.equal(shouldStartCellDrag(10, 10, 16, 10), true);
});
