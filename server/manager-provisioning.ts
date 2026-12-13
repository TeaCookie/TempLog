type FirebaseIdentity = { uid: string; email?: string; disabled?: boolean };
type FirebaseIdentityLookup = { getUser(uid: string): Promise<FirebaseIdentity> };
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
  action: 'manager.onboarded' | 'manager.removed';
  outcome: 'success' | 'failure';
}) => Promise<void>;

const noopRecorder: ManagerEventRecorder = async () => undefined;

/** Disclosure version recorded when the designated owner accepts exceptional master recovery (issue #70). */
export const MASTER_RECOVERY_DISCLOSURE_VERSION = 'master-recovery-v1';

/**
 * The advance disclosure the designated owner accepts at provisioning (spec
 * Section 7.2): the operator holds the company's offline master recovery key
 * and, in the sole exceptional case where the owner has lost both the
 * cryptographic passphrase and the personal recovery key, can technically
 * use it to access historical company data to restore the owner's access.
 * The key is never stored in the database or server configuration, and the
 * procedure is not used for routine recovery or administration.
 */
export const MASTER_RECOVERY_DISCLOSURE = 'The platform operator holds this company\'s offline master recovery key, kept physically offline and never in the database or server configuration. In the sole exceptional case where the designated owner has lost both the cryptographic passphrase and the personal recovery key, the operator may use that key under this advance agreement to create a new owner identity and rewrap retained historical session keys. The owner accepts that this technically gives the operator the capability to access historical company data during that exceptional recovery, and that the operator may be able to view it. The key is not used for routine manager recovery, onboarding, or ordinary administration.';

export type ProvisionManagerOptions = {
  /**
   * Flag this manager as the single designated company owner (spec Sections 6.4/6.6).
   * Exactly one active owner may exist; provisioning a different owner is rejected.
   * The server authorizes onboarding/rewrap initiation to the owner only.
   */
  isOwner?: boolean;
  /**
   * Record the owner's advance master-recovery agreement (spec Section 7.2)
   * at provisioning. Owner-only: exceptional recovery refuses to run until
   * this is recorded. Defaults the disclosure version to
   * `MASTER_RECOVERY_DISCLOSURE_VERSION` when recording.
   */
  masterRecoveryAcknowledged?: boolean;
  masterRecoveryDisclosureVersion?: string;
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
  optionsOrRecorder: ProvisionManagerOptions | ManagerEventRecorder = {},
  maybeRecorder?: ManagerEventRecorder,
): Promise<{ uid: string; email: string; isOwner: boolean; masterRecoveryDisclosureVersion: string | null }> {
  const options = typeof optionsOrRecorder === 'function' ? {} : optionsOrRecorder;
  const recordEvent = typeof optionsOrRecorder === 'function' ? optionsOrRecorder : (maybeRecorder ?? noopRecorder);
  const identity = await auth.getUser(uid);
  if (!identity.email || identity.disabled) throw new Error('Firebase identity must have an email and be enabled');
  const isOwner = options.isOwner === true;
  const recordAgreement = options.masterRecoveryAcknowledged === true;
  if (recordAgreement && !isOwner) {
    throw new Error('The master-recovery agreement can only be recorded for the designated owner');
  }
  const disclosureVersion = recordAgreement
    ? (typeof options.masterRecoveryDisclosureVersion === 'string' && options.masterRecoveryDisclosureVersion.trim()
      ? options.masterRecoveryDisclosureVersion.trim().slice(0, 64)
      : MASTER_RECOVERY_DISCLOSURE_VERSION)
    : null;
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
  if (recordAgreement && disclosureVersion) {
    // Advance agreement (spec 7.2): recorded once at provisioning and never
    // cleared by later re-provisioning, so exceptional recovery can require it.
    await database.query(`UPDATE app_users SET master_recovery_agreed_at = COALESCE(master_recovery_agreed_at, NOW()),
      master_recovery_disclosure_version = $2, updated_at = NOW() WHERE firebase_uid = $1 AND role = 'manager'`,
      [identity.uid, disclosureVersion]);
  }
  await recordEvent({
    actorUid: null, actorEmail: null, targetUid: identity.uid,
    action: 'manager.onboarded', outcome: 'success',
  });
  return { uid: identity.uid, email: identity.email, isOwner, masterRecoveryDisclosureVersion: disclosureVersion };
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
