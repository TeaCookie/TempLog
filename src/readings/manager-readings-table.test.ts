import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampSectionPopupPosition, sectionStartRows, selectionRectangle, shouldStartCellDrag } from './manager-readings-table.js';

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

test('section starts are the first row of each named run (#190)', () => {
  assert.deepEqual(sectionStartRows([null, 'Freezer', 'Freezer', null, 'Fridge', 'Fridge', 'Freezer']), new Set([2, 5, 7]));
  assert.deepEqual(sectionStartRows(['Freezer', 'Freezer']), new Set([1]));
  assert.deepEqual(sectionStartRows([null, null]), new Set());
  assert.deepEqual(sectionStartRows([]), new Set());
});

test('section popup anchors right of the row header (#190)', () => {
  const rect = { left: 8, top: 100, width: 36, height: 40 };
  assert.deepEqual(clampSectionPopupPosition(rect, 1280, 800, 400, 96), { left: 252, top: 120 });
});

test('section popup stays fully inside a narrow viewport (#190)', () => {
  const rect = { left: 8, top: 100, width: 36, height: 40 };
  const position = clampSectionPopupPosition(rect, 360, 640, 328, 96);
  assert.deepEqual(position, { left: 180, top: 120 });
  assert.ok(position.left - 328 / 2 >= 0 && position.left + 328 / 2 <= 360);
});

test('section popup clamps at the bottom edge (#190)', () => {
  const rect = { left: 8, top: 780, width: 36, height: 40 };
  assert.deepEqual(clampSectionPopupPosition(rect, 1280, 800, 400, 96), { left: 252, top: 736 });
});
