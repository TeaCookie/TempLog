import { SESSION_RETENTION_MS } from './retention.js';

// Security-event taxonomy and storage (spec Sections 9.3 and 12.1).
//
// Integrator API for other issues (#69 rewrap, #74 throttling, #76 sessions):
//
//   import { recordSecurityEvent, ensureSecurityEventSchema } from './security-events.js';
//   await ensureSecurityEventSchema(db);
//   await recordSecurityEvent(db, {
//     actorUid: user.uid, actorEmail: user.email,
//     targetUid: ..., targetId: ...,
//     action: 'rewrap.committed', outcome: 'success',
//   });
//
// Records hold actor, target, action, outcome and timestamp ONLY. Unknown
// extra fields on the input object are ignored (never spread into the row),
// so callers cannot accidentally persist passphrases, private keys, recovery
// keys or plaintext readings through this helper. The event class is derived
// from the action taxonomy below, never supplied by the caller.

export type SecurityEventClass = 'routine' | 'significant';
export type SecurityEventOutcome = 'success' | 'failure';

export const ROUTINE_SECURITY_ACTIONS = [
  'login.success',
  'login.failure',
  'logout.success',
  'session.refresh',
  'device.registered',
  'device.expired',
  'device.registration_email_failed',
  'envelope.fetch',
  'key-envelope.fetch',
] as const;

export const SIGNIFICANT_SECURITY_ACTIONS = [
  'manager.onboarded',
  'manager.removed',
  'manager.admission',
  'account.disabled',
  'account.enabled',
  'account.deleted',
  'manager.key-reset-requested',
  'manager.key-reset-completed',
  'compromise.reported',
  'owner.recovery',
  'owner.recovery-agreement',
  'owner.bootstrapped',
  'rewrap.started',
  'rewrap.committed',
  'key.rotation',
  'recovery.key-rotated',
  'device.revoked',
  'company.deleted',
  'session.backfilled',
] as const;

export type RoutineSecurityAction = (typeof ROUTINE_SECURITY_ACTIONS)[number];
export type SignificantSecurityAction = (typeof SIGNIFICANT_SECURITY_ACTIONS)[number];
export type SecurityAction = RoutineSecurityAction | SignificantSecurityAction;

const ROUTINE = new Set<string>(ROUTINE_SECURITY_ACTIONS);
const SIGNIFICANT = new Set<string>(SIGNIFICANT_SECURITY_ACTIONS);

export function securityEventClass(action: string): SecurityEventClass {
  if (ROUTINE.has(action)) return 'routine';
  if (SIGNIFICANT.has(action)) return 'significant';
  throw new Error(`Unknown security event action: ${action}`);
}

// Routine security records share the session-retention window (spec Section
// 9.3); the single value is owned by retention.ts (#35).
export const ROUTINE_SECURITY_RETENTION_MS = SESSION_RETENTION_MS;

export type SecurityEventDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
};

export type SecurityEventInput = {
  actorUid?: string | null;
  actorEmail?: string | null;
  targetUid?: string | null;
  targetId?: string | null;
  action: SecurityAction;
  outcome: SecurityEventOutcome;
};

export type SecurityEventRow = {
  id: string;
  actorUid: string | null;
  actorEmail: string | null;
  targetUid: string | null;
  targetId: string | null;
  action: string;
  outcome: string;
  eventClass: SecurityEventClass;
  createdAt: string;
};

function clean(value: string | null | undefined, max = 320): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, max);
  return trimmed || null;
}

export async function ensureSecurityEventSchema(database: SecurityEventDatabase): Promise<void> {
  // Unified schema shared with manager-identities.ts (#69/#74): that module's
  // rewrap/throttle writer uses `target`/`operation_id`, outcomes 'allowed'
  // and 'throttled', and UUID ids, while this module writes classified
  // success/failure events. One table shape serves both writers; the ALTERs
  // below converge databases created by either older schema.
  await database.query(`
    CREATE TABLE IF NOT EXISTS security_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_uid TEXT,
      actor_email TEXT,
      target_uid TEXT,
      target_id TEXT,
      target TEXT,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL,
      event_class TEXT,
      operation_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS actor_email TEXT');
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target_uid TEXT');
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target_id TEXT');
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS target TEXT');
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS event_class TEXT');
  await database.query('ALTER TABLE security_events ADD COLUMN IF NOT EXISTS operation_id UUID');
  await database.query('ALTER TABLE security_events ALTER COLUMN actor_uid DROP NOT NULL');
  await database.query('ALTER TABLE security_events ALTER COLUMN target DROP NOT NULL');
  await database.query('ALTER TABLE security_events ALTER COLUMN event_class DROP NOT NULL');
  await database.query('ALTER TABLE security_events DROP CONSTRAINT IF EXISTS security_events_outcome_check');
  await database.query('ALTER TABLE security_events DROP CONSTRAINT IF EXISTS security_events_event_class_check');
  await database.query('CREATE INDEX IF NOT EXISTS security_events_created_at_idx ON security_events (created_at DESC)');
  await database.query('CREATE INDEX IF NOT EXISTS security_events_class_created_idx ON security_events (event_class, created_at)');
}

export async function recordSecurityEvent(
  database: SecurityEventDatabase,
  input: SecurityEventInput,
): Promise<void> {
  const eventClass = securityEventClass(input.action);
  if (input.outcome !== 'success' && input.outcome !== 'failure') {
    throw new Error(`Invalid security event outcome: ${String(input.outcome)}`);
  }
  // Explicit column list only: extra properties on `input` are dropped here.
  await database.query(
    `INSERT INTO security_events (actor_uid, actor_email, target_uid, target_id, action, outcome, event_class)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      clean(input.actorUid),
      clean(input.actorEmail, 254),
      clean(input.targetUid),
      clean(input.targetId),
      input.action,
      input.outcome,
      eventClass,
    ],
  );
}

/** Deletes routine events older than `now - 90 days`. Significant events are never deleted. Returns rows removed. */
export async function purgeRoutineSecurityEvents(
  database: SecurityEventDatabase,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - ROUTINE_SECURITY_RETENTION_MS);
  // Rows written by manager-identities.ts before event_class was populated
  // have a NULL class; treat NULL-class rows whose action is a known
  // routine action as routine so the 90-day rule still applies to them.
  // NULL-class significant actions are kept (purge never deletes them).
  const routinePlaceholders = ROUTINE_SECURITY_ACTIONS.map((_, index) => `$${index + 2}`).join(',');
  const result = await database.query(
    `DELETE FROM security_events WHERE created_at < $1 AND (event_class = 'routine' OR (event_class IS NULL AND action IN (${routinePlaceholders})))`,
    [cutoff.toISOString(), ...ROUTINE_SECURITY_ACTIONS],
  );
  return result.rowCount ?? 0;
}

export function securityEventJson(row: Record<string, unknown>): SecurityEventRow {
  const action = String(row.action);
  const storedClass = row.event_class as SecurityEventClass | null | undefined;
  let eventClass: SecurityEventClass;
  if (storedClass === 'routine' || storedClass === 'significant') {
    eventClass = storedClass;
  } else {
    // Legacy NULL-class rows: derive from the taxonomy; unknown actions
    // surface as significant (retained) rather than a null cast.
    try { eventClass = securityEventClass(action); }
    catch { eventClass = 'significant'; }
  }
  return {
    id: String(row.id),
    actorUid: (row.actor_uid as string | null) ?? null,
    actorEmail: (row.actor_email as string | null) ?? null,
    targetUid: (row.target_uid as string | null) ?? null,
    targetId: (row.target_id as string | null) ?? null,
    action,
    outcome: String(row.outcome),
    eventClass,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

export async function listSecurityEvents(
  database: SecurityEventDatabase,
  limit = 100,
): Promise<SecurityEventRow[]> {
  const capped = Math.min(500, Math.max(1, Math.floor(limit) || 100));
  const result = await database.query(
    `SELECT id, actor_uid, actor_email, target_uid, target_id, action, outcome, event_class, created_at
     FROM security_events ORDER BY created_at DESC, id DESC LIMIT $1`,
    [capped],
  );
  return result.rows.map(securityEventJson);
}
