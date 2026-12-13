// Session retention (issue #35, spec Sections 5.4 and 9.1).
//
// This module owns THE retention window. Every consumer imports the value
// from here instead of repeating a literal: the live purge in
// sessions/router.ts and the dashboard ranges (#25-#27).
//
// Issue #27 note: this base branch predates #35, so only the window seam
// (constant, cutoff, window, expiry check) lives here. The restore-time
// purge and company-tombstone handling remain #35's scope and land with it;
// nothing here duplicates them.
//
// The window is a rolling 90 days measured from the beginning of the hour
// slot (`sessions.hour_slot`), NOT from first upload (`uploaded_at`): a
// session recorded in an old hour slot expires on that slot's schedule even
// if the recorder only synced it recently. There is no fixed session-count
// cap (the 50 in this project is the row count per session).
//
// A session is expired when `hour_slot < now - SESSION_RETENTION_DAYS`.
// The comparison is strict, matching the DELETE the app has always run:
// a slot exactly 90 days old is still retained, one millisecond older is not.
//
// The client mirrors this window in `HISTORY_RETENTION_DAYS`
// (src/readings/history-graph.ts); keep the two in step.

export const SESSION_RETENTION_DAYS = 90;
export const SESSION_RETENTION_MS = SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** The exclusive cutoff: hour slots before this instant are expired. */
export function sessionRetentionCutoff(now: Date = new Date()): Date {
  if (Number.isNaN(now.getTime())) throw new Error('sessionRetentionCutoff requires a valid date');
  return new Date(now.getTime() - SESSION_RETENTION_MS);
}

/** The retained window ending at `now`; dashboard ranges (#25-#27) import this. */
export function sessionRetentionWindow(now: Date = new Date()): { start: Date; end: Date; days: number } {
  return { start: sessionRetentionCutoff(now), end: now, days: SESSION_RETENTION_DAYS };
}

export function isSessionExpired(hourSlot: Date | string, now: Date = new Date()): boolean {
  const slotMs = new Date(hourSlot).getTime();
  if (Number.isNaN(slotMs)) throw new Error('isSessionExpired requires a valid hour slot');
  return slotMs < sessionRetentionCutoff(now).getTime();
}
