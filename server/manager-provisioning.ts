type FirebaseIdentity = { uid: string; email?: string; disabled?: boolean };
type FirebaseIdentityLookup = { getUser(uid: string): Promise<FirebaseIdentity> };
type RoleDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<{ email: string }>; rowCount: number | null }>;
};

export async function provisionManager(auth: FirebaseIdentityLookup, database: RoleDatabase, uid: string): Promise<{ uid: string; email: string }> {
  const identity = await auth.getUser(uid);
  if (!identity.email || identity.disabled) throw new Error('Firebase identity must have an email and be enabled');
  await database.query(`INSERT INTO app_users (firebase_uid,email,role,active) VALUES ($1,$2,'manager',TRUE)
    ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='manager', active=TRUE, updated_at=NOW()`,
    [identity.uid, identity.email]);
  return { uid: identity.uid, email: identity.email };
}

export async function revokeManager(database: RoleDatabase, uid: string): Promise<{ uid: string; email: string }> {
  const result = await database.query(`UPDATE app_users SET active=FALSE, updated_at=NOW()
    WHERE firebase_uid=$1 AND role='manager' AND active=TRUE RETURNING email`, [uid]);
  if (!result.rowCount) throw new Error('No active manager assignment found for this UID');
  return { uid, email: result.rows[0].email };
}
