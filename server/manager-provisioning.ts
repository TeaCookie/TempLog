type FirebaseIdentity = { uid: string; email?: string; disabled?: boolean };
type FirebaseIdentityLookup = { getUser(uid: string): Promise<FirebaseIdentity> };
type RoleDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<{ email: string }>; rowCount: number | null }>;
};

// Optional significant-event recorder (#71). Production CLI wiring passes a
// `recordSecurityEvent` bound recorder; existing callers without one keep the
// previous behavior. The recorder receives actor/target/action/outcome only.
export type ManagerEventRecorder = (event: {
  actorUid: string | null;
  actorEmail: string | null;
  targetUid: string;
  action: 'manager.onboarded' | 'manager.removed';
  outcome: 'success' | 'failure';
}) => Promise<void>;

const noopRecorder: ManagerEventRecorder = async () => undefined;

export async function provisionManager(
  auth: FirebaseIdentityLookup,
  database: RoleDatabase,
  uid: string,
  recordEvent: ManagerEventRecorder = noopRecorder,
): Promise<{ uid: string; email: string }> {
  const identity = await auth.getUser(uid);
  if (!identity.email || identity.disabled) throw new Error('Firebase identity must have an email and be enabled');
  await database.query(`INSERT INTO app_users (firebase_uid,email,role,active) VALUES ($1,$2,'manager',TRUE)
    ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='manager', active=TRUE, updated_at=NOW()`,
    [identity.uid, identity.email]);
  await recordEvent({
    actorUid: null, actorEmail: null, targetUid: identity.uid,
    action: 'manager.onboarded', outcome: 'success',
  });
  return { uid: identity.uid, email: identity.email };
}

export async function revokeManager(
  database: RoleDatabase,
  uid: string,
  actor: { uid: string; email: string } | ManagerEventRecorder = noopRecorder,
  maybeRecorder?: ManagerEventRecorder,
): Promise<{ uid: string; email: string }> {
  const recordEvent: ManagerEventRecorder =
    typeof actor === 'function' ? actor : (maybeRecorder ?? noopRecorder);
  const actorInfo = typeof actor === 'function' ? null : actor;
  const result = await database.query(`UPDATE app_users SET active=FALSE, updated_at=NOW()
    WHERE firebase_uid=$1 AND role='manager' AND active=TRUE RETURNING email`, [uid]);
  if (!result.rowCount) throw new Error('No active manager assignment found for this UID');
  await recordEvent({
    actorUid: actorInfo?.uid ?? null, actorEmail: actorInfo?.email ?? null, targetUid: uid,
    action: 'manager.removed', outcome: 'success',
  });
  return { uid, email: result.rows[0].email };
}
