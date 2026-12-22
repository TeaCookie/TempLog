// Shared manager-void helpers (#72, spec Sections 8.1-8.4).
//
// Void state lives server-side, unencrypted, against (session, row, field)
// and is joined onto decrypted payloads here, at presentation time only.
// The encrypted measurement is never modified by voiding: a delayed valid
// reading that arrives after its cell was voided therefore displays as
// void, and restoring the cell immediately returns it to calculations.
//
// This module is the single documented filter future graphs (#25-#29),
// summaries, reports, and exports must use: route every numeric reading
// through `isVoided` / `summarizeSession` (or an equivalent check against
// the current void set) so voided points stay visible but faded and are
// excluded from all calculations, while restored points count again.
// Already-generated exports are snapshots and intentionally do not change.

export type ReadingField = 'temp' | 'product';

export type CellChange =
  | { state: 'value'; value: number; recordedAt: string }
  | { state: 'empty'; recordedAt: string };

export type SessionCellState = 'not-recorded' | 'value' | 'empty';

export type SessionCell = {
  state: SessionCellState;
  value?: number;
  history: CellChange[];
};

export type SessionPayloadRow = {
  number: number;
  temp: SessionCell;
  product: SessionCell;
};

/**
 * Backfill provenance (#145): present only on sessions a manager entered
 * later for a wholly missed hour, from paper. Optional and backwards
 * compatible: payloads without it remain valid everywhere. Shown in the
 * manager hourly view only, never in print/export/graphs.
 */
export type SessionBackfillProvenance = {
  backfilledFromPaper: true;
  /** Exact hour-slot start; every cell in the session is recorded at this instant. */
  readingTime: string;
  /** When the manager entered the backfill (audit trail). */
  entryTime: string;
  enteredByManagerUid: string;
  /** Optional recorder who was on shift for the missed hour. */
  enteredForRecorderUid?: string;
  note?: string;
};

export type SessionPayload = {
  version: 1;
  hourSlot: string;
  rows: SessionPayloadRow[];
  backfill?: SessionBackfillProvenance;
};

/** One currently-voided cell annotation as returned by the server. */
export type VoidAnnotation = {
  row: number;
  field: ReadingField;
  voided?: boolean;
  updatedBy?: string | null;
  updatedByEmail?: string | null;
  updatedAt?: string | null;
};

export type VoidAuditEntry = {
  id: string;
  managerUid: string;
  managerEmail: string | null;
  previousVoided: boolean;
  newVoided: boolean;
  changedAt: string | null;
};

/** Canonical key for a cell inside one session payload. */
export function cellKey(row: number, field: ReadingField): string {
  return `${row}:${field}`;
}

/**
 * Build the current void set for one session from server annotations.
 * Entries with `voided === false` (restored) are treated as not voided.
 */
export function voidKeySet(annotations: readonly VoidAnnotation[] | undefined | null): Set<string> {
  const keys = new Set<string>();
  for (const annotation of annotations ?? []) {
    if (annotation.voided === false) keys.delete(cellKey(annotation.row, annotation.field));
    else keys.add(cellKey(annotation.row, annotation.field));
  }
  return keys;
}

/** True when the cell is currently voided in the given void set. */
export function isVoided(voids: ReadonlySet<string>, row: number, field: ReadingField): boolean {
  return voids.has(cellKey(row, field));
}

export type AnnotatedCell = SessionCell & { voided: boolean; counted: boolean };

export type AnnotatedRow = {
  number: number;
  temp: AnnotatedCell;
  product: AnnotatedCell;
};

/**
 * Join current void annotations onto a decrypted payload for display.
 * This is the presentation-layer join that makes delayed readings inherit
 * an existing annotation: the payload copy is annotated, never rewritten.
 * `counted` is true only for recorded values that are not voided.
 */
export function withVoidState(payload: SessionPayload, voids: ReadonlySet<string>): AnnotatedRow[] {
  return payload.rows.map(row => ({
    number: row.number,
    temp: annotateCell(row.temp, isVoided(voids, row.number, 'temp')),
    product: annotateCell(row.product, isVoided(voids, row.number, 'product')),
  }));
}

function annotateCell(cell: SessionCell, voided: boolean): AnnotatedCell {
  return { ...cell, voided, counted: cell.state === 'value' && !voided };
}

export type FieldSummary = {
  /** Mean of counted values, or null when no counted values remain. */
  average: number | null;
  /** Number of counted (recorded and not voided) value cells. */
  counted: number;
  /** Number of value cells excluded because they are voided. */
  voidedValues: number;
  /** Number of cells marked empty (never counted, void or not). */
  empty: number;
};

export type SessionSummary = {
  temp: FieldSummary;
  product: FieldSummary;
};

/**
 * Summarize one decrypted session payload, excluding voided cells from
 * every number. Restoring a cell (removing it from `voids`) immediately
 * returns its value to the summary. Missing (not-recorded) and empty
 * cells never contribute.
 */
export function summarizeSession(payload: SessionPayload, voids: ReadonlySet<string>): SessionSummary {
  return {
    temp: summarizeField(payload, voids, 'temp'),
    product: summarizeField(payload, voids, 'product'),
  };
}

function summarizeField(payload: SessionPayload, voids: ReadonlySet<string>, field: ReadingField): FieldSummary {
  let counted = 0;
  let voidedValues = 0;
  let empty = 0;
  let total = 0;
  for (const row of payload.rows) {
    const cell = row[field];
    if (cell.state === 'empty') empty += 1;
    if (cell.state !== 'value' || typeof cell.value !== 'number') continue;
    if (isVoided(voids, row.number, field)) voidedValues += 1;
    else { counted += 1; total += cell.value; }
  }
  return { average: counted === 0 ? null : total / counted, counted, voidedValues, empty };
}

/**
 * The single exclusion predicate for future graphs and calculations:
 * a reading participates numerically only when it has a value and its
 * cell is not currently voided.
 */
export function isCountedValue(cell: SessionCell, voided: boolean): boolean {
  return cell.state === 'value' && typeof cell.value === 'number' && !voided;
}
