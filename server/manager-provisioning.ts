type FirebaseIdentity = { uid: string; email?: string; disabled?: boolean };
type FirebaseIdentityLookup = {
  getUser(uid: string): Promise<FirebaseIdentity>;
  // Optional (#134): stamps the role custom claim the client reads from
  // its own ID token for enrollment routing. Absent on test doubles.
  setCustomUserClaims?(uid: string, claims: { role: string }): Promise<unknown>;
};
type RoleDatabase = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Array<{ email: string; firebase_uid?: string }>; rowCount: number | null }>;
};

// Optional significant-event recorder (#71). Production CLI wiring passes a
// `recordSecurityEvent` bound recorder; existing callers without one keep the
// previous behavior. The recorder receives actor/target/action/outcome only.
export type ManagerEventRecorder = (event: {
  actorUid: string | null;
  actorEmail: string | null;
  targetUid: string;
  action: 'manager.onboarded' | 'manager.removed' | 'owner.bootstrapped';
  outcome: 'success' | 'failure';
}) => Promise<void>;

const noopRecorder: ManagerEventRecorder = async () => undefined;

export type ProvisionManagerOptions = {
  /**
   * Flag this manager as the single designated company owner (spec Sections 6.4/6.6).
   * Exactly one active owner may exist; provisioning a different owner is rejected.
   * The server authorizes onboarding/rewrap initiation to the owner only.
   */
  isOwner?: boolean;
};

// PowerShell drops the `--` separator before npm.ps1 runs, so npm treats
// `--owner` as its own unknown config flag and discards it, while bare
// positional words (`owner`) are forwarded. Accept both forms.
export function isOwnerProvisionFlag(flag: string | undefined): boolean {
  return flag === '--owner' || flag === 'owner';
}

/**
 * Provision a manager account. Owner designation is sticky: re-provisioning the
 * current owner without `isOwner` never clears the flag, and flagging a second
 * owner fails instead of creating two owners.
 */
export async function provisionManager(
  auth: FirebaseIdentityLookup,
  database: RoleDatabase,
  uid: string,
  optionsOrRecorder: ProvisionManagerOptions | ManagerEventRecorder = {},
  maybeRecorder?: ManagerEventRecorder,
): Promise<{ uid: string; email: string; isOwner: boolean }> {
  const options = typeof optionsOrRecorder === 'function' ? {} : optionsOrRecorder;
  const recordEvent = typeof optionsOrRecorder === 'function' ? optionsOrRecorder : (maybeRecorder ?? noopRecorder);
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
  // Role custom claim for enrollment routing (#134), best-effort like the
  // recorder path: a missing claim falls back to the UI account picker.
  await auth.setCustomUserClaims?.(identity.uid, { role: 'manager' }).catch(() => undefined);
  await recordEvent({
    actorUid: null, actorEmail: null, targetUid: identity.uid,
    action: 'manager.onboarded', outcome: 'success',
  });
  if (isOwner) {
    // First-owner provisioning is a significant bootstrap event (issue #123),
    // recorded alongside onboarding without any secret material.
    await recordEvent({
      actorUid: null, actorEmail: null, targetUid: identity.uid,
      action: 'owner.bootstrapped', outcome: 'success',
    });
  }
  return { uid: identity.uid, email: identity.email, isOwner };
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
