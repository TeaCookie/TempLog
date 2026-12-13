// Session retention (issue #35, spec Sections 5.4 and 9.1).
//
// This module owns THE retention window. Every consumer imports the value
// from here instead of repeating a literal: the live purge in
// sessions/router.ts, routine security-event retention, the restore-time
// purge below, and (when they land) late-upload acceptance (#23) and the
// dashboard ranges (#25-#27).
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

export const SESSION_RETENTION_DAYS = 90;
export const SESSION_RETENTION_MS = SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export type RetentionDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
};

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

/**
 * Permanently deletes every expired session row from the live database and
 * returns the number of rows removed. Ciphertext, iv, the v1 `wrapped_key`
 * and the v2 `key_wraps` all live on the session row, so deleting the row
 * deletes ciphertext, metadata and wraps together; `cell_voids`,
 * `cell_void_audit` and `session_reverts` (including prior ciphertexts kept
 * for revert-undo) cascade-delete with it. Because every read/recovery path
 * (manager review, rewrap, master recovery) reads the wraps from this row,
 * an expired session cannot be recovered through the master recovery key.
 */
export async function purgeExpiredSessions(database: RetentionDatabase, now: Date = new Date()): Promise<number> {
  const result = await database.query(
    'DELETE FROM sessions WHERE hour_slot < $1',
    [sessionRetentionCutoff(now).toISOString()],
  );
  return result.rowCount ?? 0;
}

// Company tombstones (spec Sections 7 and 9.1): company deletion is not
// built yet, so the tombstone table below is the seam the restore purge
// already understands. When company deletion ships it must record deleted
// companies in `deleted_company_tombstones (company_id)` and stamp sessions
// with `sessions.company_id`; the restore purge then deletes those sessions
// before the restored database serves traffic. Until then the table and
// column are absent and the tombstone step is a verified no-op.
export const DELETED_COMPANY_TOMBSTONE_TABLE = 'deleted_company_tombstones';
export const COMPANY_ID_COLUMN = 'company_id';

export type RestorePurgeResult = {
  sessionsTablePresent: boolean;
  expiredSessionsDeleted: number;
  expiredSessionsRemaining: number;
  tombstoneTablePresent: boolean;
  tombstoneCount: number;
  tombstonedSessionsDeleted: number;
  tombstonedSessionsRemaining: number;
  companyColumnPresent: boolean;
  cutoff: string;
};

async function relationExists(database: RetentionDatabase, table: string): Promise<boolean> {
  const result = await database.query(
    'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
    [table],
  );
  return result.rows.length > 0;
}

async function columnExists(database: RetentionDatabase, table: string, column: string): Promise<boolean> {
  const result = await database.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2',
    [table, column],
  );
  return result.rows.length > 0;
}

async function countRows(database: RetentionDatabase, sql: string, values?: unknown[]): Promise<number> {
  const result = await database.query(sql, values);
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Restore-time purge (spec Section 9.2, runbook in
 * docs/runbooks/neon-backup-restore.md): reapplies the 90-day retention and
 * company-tombstone purge to a restored database. Run this BEFORE the
 * restored database is returned to normal application availability; it
 * throws (fail closed) rather than reporting success while expired or
 * tombstoned sessions remain. Idempotent: safe to re-run.
 *
 * If the `sessions` table does not exist yet (legacy restored databases),
 * there are no session rows to purge and it reports that instead of failing.
 * If tombstones exist but sessions carry no `company_id` column, their data
 * cannot be identified for deletion, so it throws: the restore must not be
 * made available until the mapping exists.
 */
export async function purgeForRestore(database: RetentionDatabase, now: Date = new Date()): Promise<RestorePurgeResult> {
  const cutoff = sessionRetentionCutoff(now);
  const sessionsTablePresent = await relationExists(database, 'sessions');
  const tombstoneTablePresent = await relationExists(database, DELETED_COMPANY_TOMBSTONE_TABLE);
  const companyColumnPresent = sessionsTablePresent
    ? await columnExists(database, 'sessions', COMPANY_ID_COLUMN)
    : false;
  const tombstoneCount = tombstoneTablePresent
    ? await countRows(database, `SELECT COUNT(*)::int AS count FROM ${DELETED_COMPANY_TOMBSTONE_TABLE}`)
    : 0;

  let expiredSessionsDeleted = 0;
  let tombstonedSessionsDeleted = 0;
  if (sessionsTablePresent) {
    expiredSessionsDeleted = await purgeExpiredSessions(database, now);
    if (tombstoneCount > 0) {
      if (!companyColumnPresent) {
        throw new Error(
          `Restore purge blocked: ${tombstoneCount} deleted-company tombstone(s) exist but sessions has no ${COMPANY_ID_COLUMN} column, so tombstoned data cannot be purged. Do not return this database to availability.`,
        );
      }
      const result = await database.query(
        `DELETE FROM sessions WHERE ${COMPANY_ID_COLUMN} IN (SELECT company_id FROM ${DELETED_COMPANY_TOMBSTONE_TABLE})`,
      );
      tombstonedSessionsDeleted = result.rowCount ?? 0;
    }
  }

  const expiredSessionsRemaining = sessionsTablePresent
    ? await countRows(database, 'SELECT COUNT(*)::int AS count FROM sessions WHERE hour_slot < $1', [cutoff.toISOString()])
    : 0;
  const tombstonedSessionsRemaining = sessionsTablePresent && tombstoneCount > 0 && companyColumnPresent
    ? await countRows(
      database,
      `SELECT COUNT(*)::int AS count FROM sessions WHERE ${COMPANY_ID_COLUMN} IN (SELECT company_id FROM ${DELETED_COMPANY_TOMBSTONE_TABLE})`,
    )
    : 0;
  if (expiredSessionsRemaining > 0 || tombstonedSessionsRemaining > 0) {
    throw new Error(
      `Restore purge verification failed: ${expiredSessionsRemaining} expired and ${tombstonedSessionsRemaining} tombstoned session(s) remain. Do not return this database to availability.`,
    );
  }

  return {
    sessionsTablePresent,
    expiredSessionsDeleted,
    expiredSessionsRemaining,
    tombstoneTablePresent,
    tombstoneCount,
    tombstonedSessionsDeleted,
    tombstonedSessionsRemaining,
    companyColumnPresent,
    cutoff: cutoff.toISOString(),
  };
}
