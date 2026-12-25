/**
 * Serial saver for the encrypted local snapshot (#165) that coalesces
 * superseded states instead of persisting every intermediate one.
 *
 * Local commits paint from in-memory state immediately and hand their
 * full-state snapshots to this saver; the saver is the only writer to the
 * local store, so disk writes stay serialized among themselves while never
 * blocking entry behind network sync. When several saves queue behind a
 * slow one, only the latest queued state is written next — intermediate
 * versions were already superseded in memory and are skipped. An older
 * version enqueued after a newer one (e.g. a sync acknowledgement for the
 * previous snapshot landing after a newer commit) never displaces the
 * newer pending state: the newest version is always the last one written.
 *
 * `enqueue` resolves once the item's state — or a newer state that
 * superseded it — has been persisted, and rejects if the save that carried
 * it failed. `drain` resolves once the saver is idle, so callers that must
 * observe quiescence (a local wipe ordered after every queued save) can
 * await it without sharing the sync path.
 */
export function createCoalescingSaver<T>(
  save: (item: T) => Promise<void>,
  versionOf: (item: T) => number,
): {
  enqueue(item: T): Promise<void>;
  drain(): Promise<void>;
  isSaving(): boolean;
} {
  type Waiter = { resolve: () => void; reject: (error: unknown) => void };
  type Slot = { item: T; waiters: Waiter[] };

  let running = false;
  let queue: Slot[] = [];
  const idleWaiters = new Set<() => void>();

  async function execute(slot: Slot): Promise<void> {
    try {
      await save(slot.item);
      for (const waiter of slot.waiters) waiter.resolve();
    } catch (error) {
      for (const waiter of slot.waiters) waiter.reject(error);
    }
  }

  async function pump(): Promise<void> {
    while (queue.length > 0) {
      // Persist the most recently queued state next, transferring the
      // waiters of every queued state it supersedes. Queued states with a
      // higher version than it stay queued and run afterwards, so the
      // last write is always the newest version.
      const candidate = queue[queue.length - 1];
      const remaining: Slot[] = [];
      for (const slot of queue.slice(0, -1)) {
        if (versionOf(slot.item) <= versionOf(candidate.item)) {
          candidate.waiters.push(...slot.waiters);
        } else {
          remaining.push(slot);
        }
      }
      queue = remaining;
      await execute(candidate);
    }
    running = false;
    for (const notify of idleWaiters) notify();
    idleWaiters.clear();
  }

  return {
    enqueue(item: T): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        queue.push({ item, waiters: [{ resolve, reject }] });
        if (!running) {
          running = true;
          void pump();
        }
      });
    },
    drain(): Promise<void> {
      if (!running && queue.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => { idleWaiters.add(resolve); });
    },
    isSaving: () => running || queue.length > 0,
  };
}
