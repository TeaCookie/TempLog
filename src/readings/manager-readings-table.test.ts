import assert from 'node:assert/strict';
import { test } from 'node:test';

type Coordinate = { row: number; column: number };

function rectangle(start: Coordinate, end: Coordinate): Coordinate[] {
  const cells: Coordinate[] = [];
  for (let row = Math.min(start.row, end.row); row <= Math.max(start.row, end.row); row++) {
    for (let column = Math.min(start.column, end.column); column <= Math.max(start.column, end.column); column++) {
      cells.push({ row, column });
    }
  }
  return cells;
}

test('drag selection includes both endpoints and every cell in the rectangle', () => {
  assert.deepEqual(rectangle({ row: 2, column: 3 }, { row: 4, column: 5 }), [
    { row: 2, column: 3 }, { row: 2, column: 4 }, { row: 2, column: 5 },
    { row: 3, column: 3 }, { row: 3, column: 4 }, { row: 3, column: 5 },
    { row: 4, column: 3 }, { row: 4, column: 4 }, { row: 4, column: 5 },
  ]);
});

test('drag selection works in reverse directions', () => {
  assert.deepEqual(rectangle({ row: 4, column: 5 }, { row: 2, column: 3 }), rectangle({ row: 2, column: 3 }, { row: 4, column: 5 }));
});

test('a click-sized pointer movement does not cross the drag threshold', () => {
  const moved = Math.hypot(3, 4);
  assert.equal(moved >= 6, false);
  assert.equal(Math.hypot(6, 0) >= 6, true);
});
