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

/**
 * First row (1-based) of each named section, from the section name
 * resolved for every row in order (index 0 = row 1, null = no
 * section). A row starts a section when it is named and the previous
 * row is unnamed or named differently, so section boundaries line up
 * with runs of equal names.
 */
export function sectionStartRows(sectionNames: readonly (string | null)[]): Set<number> {
  const starts = new Set<number>();
  sectionNames.forEach((sectionName, index) => {
    if (sectionName !== null && (index === 0 || sectionNames[index - 1] !== sectionName)) {
      starts.add(index + 1);
    }
  });
  return starts;
}

export type PopupAnchorRect = { left: number; top: number; width: number; height: number };

/**
 * Center position for the section-name popup anchored just right of
 * its row header, clamped fully inside the viewport with the same
 * inset math as the cell-details popup (`showCellPopup`): the center
 * stays between `inset` and `viewport - inset` on both axes, where
 * the inset is half the popup size plus 16px (capped at half the
 * viewport). The popup element itself is centered on the returned
 * point (translate(-50%, -50%)).
 */
export function clampSectionPopupPosition(
  rect: PopupAnchorRect,
  viewportWidth: number,
  viewportHeight: number,
  popupWidth: number,
  popupHeight: number,
): { left: number; top: number } {
  const width = Math.max(0, viewportWidth);
  const height = Math.max(0, viewportHeight);
  const horizontalInset = Math.min(width / 2, Math.max(0, popupWidth) / 2 + 16);
  const verticalInset = Math.min(height / 2, Math.max(0, popupHeight) / 2 + 16);
  const idealLeft = rect.left + rect.width + 8 + Math.max(0, popupWidth) / 2;
  const centerY = rect.top + rect.height / 2;
  return {
    left: Math.max(horizontalInset, Math.min(width - horizontalInset, idealLeft)),
    top: Math.max(verticalInset, Math.min(height - verticalInset, centerY)),
  };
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
