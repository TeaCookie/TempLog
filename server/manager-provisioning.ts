type FirebaseIdentity = { uid: string; email?: string; disabled?: boolean };
type FirebaseIdentityLookup = { getUser(uid: string): Promise<FirebaseIdentity> };
type RoleDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<{ email: string; firebase_uid?: string }>; rowCount: number | null }>;
};

export type ProvisionManagerOptions = {
  /**
   * Flag this manager as the single designated company owner (spec Sections 6.4/6.6).
   * Exactly one active owner may exist; provisioning a different owner is rejected.
   * The server authorizes onboarding/rewrap initiation to the owner only.
   */
  isOwner?: boolean;
};

/**
 * Provision a manager account. Owner designation is sticky: re-provisioning the
 * current owner without `isOwner` never clears the flag, and flagging a second
 * owner fails instead of creating two owners.
 */
export async function provisionManager(
  auth: FirebaseIdentityLookup,
  database: RoleDatabase,
  uid: string,
  options: ProvisionManagerOptions = {},
): Promise<{ uid: string; email: string; isOwner: boolean }> {
  const identity = await auth.getUser(uid);
  if (!identity.email || identity.disabled) throw new Error('Firebase identity must have an email and be enabled');
  const isOwner = options.isOwner === true;
  if (isOwner) {
    const existing = await database.query(
      "SELECT firebase_uid FROM app_users WHERE is_owner = TRUE AND active = TRUE AND firebase_uid <> $1",
      [identity.uid],
    );
    if (existing.rowCount) throw new Error('A designated company owner is already flagged for another manager');
  }
  await database.query(`INSERT INTO app_users (firebase_uid,email,role,active,is_owner) VALUES ($1,$2,'manager',TRUE,$3)
    ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='manager', active=TRUE,
      is_owner = app_users.is_owner OR EXCLUDED.is_owner, updated_at=NOW()`,
    [identity.uid, identity.email, isOwner]);
  return { uid: identity.uid, email: identity.email, isOwner };
}

export async function revokeManager(database: RoleDatabase, uid: string): Promise<{ uid: string; email: string }> {
  const result = await database.query(`UPDATE app_users SET active=FALSE, updated_at=NOW()
    WHERE firebase_uid=$1 AND role='manager' AND active=TRUE RETURNING email`, [uid]);
  if (!result.rowCount) throw new Error('No active manager assignment found for this UID');
  return { uid, email: result.rows[0].email };
}
