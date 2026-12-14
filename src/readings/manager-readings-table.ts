export type CellCoordinate = { row: number; column: number };

/** All row/column coordinates in an inclusive rectangular selection. */
export function selectionRectangle(start: CellCoordinate, end: CellCoordinate): CellCoordinate[] {
  const cells: CellCoordinate[] = [];
  for (let row = Math.min(start.row, end.row); row <= Math.max(start.row, end.row); row++) {
    for (let column = Math.min(start.column, end.column); column <= Math.max(start.column, end.column); column++) {
      cells.push({ row, column });
    }
  }
  return cells;
}

/** Require a small intentional pointer movement before turning a click into a drag. */
export function shouldStartCellDrag(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  threshold = 6,
): boolean {
  return Math.hypot(currentX - startX, currentY - startY) >= threshold;
}
