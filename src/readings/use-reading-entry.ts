import React from 'react';
import {
  advanceFocus,
  appendDigit,
  applyCellClear,
  applyManualReading,
  applyProductEmpty,
  entrySeed,
  parseManualReading,
  ROW_COUNT,
  type FocusedCell,
} from './reading-cells';
import { keyboardMovement } from './reading-entry';
import type { LocalCells, LocalSessionState } from './local-session-store';

/**
 * Manual reading-entry state for the recorder form (issue #68 extraction
 * from ReadingForm). This hook owns only the entry controls: the focused
 * cell, the numpad draft, and the negative / skip-product toggles, plus
 * the manual Save & next, Mark empty & next, and arrow-key handlers that
 * act on them. Session lifecycle, persistence, and synchronization stay
 * in useRecorderSession; the session reaches this state only through the
 * reset callbacks ReadingForm wires into `callbacksRef` (clear the draft
 * after a commit, reset focus after a Finish wipe).
 *
 * The ref mirrors exist so async voice saves queued in
 * use-reading-voice.ts always read the latest focus and toggles instead
 * of a stale render closure.
 */
export interface ReadingEntrySession {
  cells: LocalCells;
  saving: boolean;
  finishRequested: boolean;
  setSaving: (saving: boolean) => void;
  setStatus: (status: string) => void;
  editableNow: () => boolean;
  commitCells: (cells: LocalCells) => Promise<boolean>;
  getLocalState: () => LocalSessionState | null;
}

export function useReadingEntry(session: ReadingEntrySession) {
  const { cells, saving, finishRequested, setSaving, setStatus } = session;
  const [focused, setFocused] = React.useState<FocusedCell>({ row: 0, field: 'temp' });
  const [value, setValue] = React.useState('');
  const [negative, setNegative] = React.useState(true);
  const [skipProduct, setSkipProduct] = React.useState(false);

  const focusedRef = React.useRef(focused);
  const negativeRef = React.useRef(negative);
  const skipProductRef = React.useRef(skipProduct);
  React.useEffect(() => { focusedRef.current = focused; }, [focused]);
  React.useEffect(() => { negativeRef.current = negative; }, [negative]);
  React.useEffect(() => { skipProductRef.current = skipProduct; }, [skipProduct]);

  /** Focus a cell and mirror it synchronously for queued voice saves. */
  function setFocusedAndRef(next: FocusedCell) {
    focusedRef.current = next;
    setFocused(next);
  }

  function focusCell(next: FocusedCell) {
    focusedRef.current = next;
    const seed = entrySeed(cells[next.row][next.field]);
    setFocused(next);
    setValue(seed.text);
    if (seed.negative !== null) setNegative(seed.negative);
    setStatus('');
  }

  function moveFocus(rowDelta: number, fieldDelta: number) {
    focusCell(advanceFocus(focused, rowDelta, fieldDelta, ROW_COUNT));
  }

  function enterDigit(digit: string) {
    setValue((current) => appendDigit(current, digit));
    setStatus('');
  }

  async function markProductEmpty() {
    const cell = focused;
    if (cell.field !== 'product' || saving || !session.editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const applied = applyProductEmpty({ cells, focused: cell, recordedAt: new Date().toISOString(), rowCount: ROW_COUNT });
      if (await session.commitCells(applied.cells)) {
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    } finally { setSaving(false); }
  }

  /**
   * Clear the focused cell (#132): a saved value becomes an empty cell —
   * visibly cleared here and uploaded as empty at Finish, with the old
   * value kept only in the cell history. With no saved value it just
   * empties the unsaved draft. Focus stays on the cell either way.
   */
  async function clearCell() {
    if (saving || !session.editableNow()) return;
    const recorded = cells[focused.row][focused.field];
    if (!recorded) {
      setValue('');
      setStatus('Entry cleared.');
      return;
    }
    if (recorded.state === 'empty') {
      setValue('');
      setStatus('Cell is already empty.');
      return;
    }
    setSaving(true); setStatus('');
    try {
      const applied = applyCellClear({ cells, focused, recordedAt: new Date().toISOString(), rowCount: ROW_COUNT });
      if (await session.commitCells(applied.cells)) {
        setValue('');
        setStatus(applied.status);
      }
    } finally { setSaving(false); }
  }

  async function saveReading() {
    const reading = parseManualReading(value, negative);
    if (reading === null) { setStatus('Enter a valid temperature.'); return; }
    if (saving || !session.editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const applied = applyManualReading({
        cells, focused, reading, skipProduct, recordedAt: new Date().toISOString(), rowCount: ROW_COUNT,
      });
      if (await session.commitCells(applied.cells)) {
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    } finally { setSaving(false); }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (saving || finishRequested) return;
    const movement = keyboardMovement(event.key);
    if (movement) {
      event.preventDefault();
      moveFocus(...movement);
    }
  }

  return {
    focused, value, negative, skipProduct,
    focusedRef, negativeRef, skipProductRef,
    setFocused, setFocusedAndRef,
    focusCell, moveFocus, enterDigit, handleKeyDown,
    saveReading, markProductEmpty, clearCell,
    backspace: () => setValue((current) => current.slice(0, -1)),
    toggleNegative: () => setNegative((current) => !current),
    toggleSkipProduct: () => setSkipProduct((current) => !current),
    /** Session callback: clear the numpad draft after a local commit. */
    onCommitted: () => setValue(''),
    /** Session callback: reset draft and focus after a Finish wipe. */
    onSessionCleared: () => {
      setValue('');
      setFocused({ row: 0, field: 'temp' });
    },
  };
}

export type ReadingEntry = ReturnType<typeof useReadingEntry>;
