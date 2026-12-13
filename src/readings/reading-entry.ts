/**
 * Pure reading-entry decisions extracted from ReadingForm (issue #68):
 * arrow-key movement mapping and the serial queue behind queued voice
 * saves. No React, storage, or network access lives here, so both rules
 * stay unit-testable; use-reading-entry.ts and use-reading-voice.ts wire
 * them to the session hook.
 */

/** Row/field delta for an arrow key, or null for any other key. */
export function keyboardMovement(key: string): [number, number] | null {
  switch (key) {
    case 'ArrowUp': return [-1, 0];
    case 'ArrowDown': return [1, 0];
    case 'ArrowLeft': return [0, -1];
    case 'ArrowRight': return [0, 1];
    default: return null;
  }
}

/**
 * Run `run` after `queue` settles, whether it resolved or rejected, so one
 * failed voice save never blocks later queued saves. The returned promise
 * carries `run`'s own outcome; callers that keep a queue tail swallow it
 * (see use-reading-voice.ts).
 */
export function chainSerial<T>(queue: Promise<unknown>, run: () => Promise<T>): Promise<T> {
  return queue.then(run, run);
}
