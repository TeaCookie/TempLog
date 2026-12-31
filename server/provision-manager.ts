import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { isOwnerProvisionFlag, provisionManager, revokeManager } from './manager-provisioning.js';
import { ensureSecurityEventSchema, recordSecurityEvent } from './security-events.js';
import { MANAGER_IDENTITY_SCHEMA_SQL } from './manager-identities.js';
import {
  attachOwnerMasterRecoveryEnvelope,
  ensureOwnerRecoverySchema,
  getOwnerBootstrapStatus,
  recordOwnerRecoveryAgreement,
  reconcileLegacyOwner,
  verifyOwnerBootstrap,
  verifyRecorderBootstrapState,
} from './owner-recovery.js';

const { Pool } = pg;
const [action, uid, flag] = process.argv.slice(2);
const ACTIONS = ['provision', 'revoke', 'attach-master', 'verify-owner', 'reconcile-owner', 'verify-recorder'];
const USAGE = 'Usage: npm run manager:access -- <provision|revoke|attach-master|verify-owner|reconcile-owner|verify-recorder> <firebase-uid> [owner|--owner|<envelope-file>]';
if (!ACTIONS.includes(action) || !uid ||
  (flag !== undefined && action === 'provision' && !isOwnerProvisionFlag(flag)) ||
  (flag !== undefined && action !== 'provision' && action !== 'attach-master') ||
  (action === 'attach-master' && !flag)) {
  throw new Error(USAGE);
}
const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY, DATABASE_URL } = process.env;
if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY || !DATABASE_URL) {
  throw new Error('Firebase service-account and DATABASE_URL environment variables are required');
}
const app = getApps()[0] ?? initializeApp({
  credential: cert({ projectId: FIREBASE_PROJECT_ID, clientEmail: FIREBASE_CLIENT_EMAIL, privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g,'\n') }),
  projectId: FIREBASE_PROJECT_ID,
});
const auth = getAuth(app);
const database = new Pool({ connectionString: DATABASE_URL });
try {
  await database.query(`CREATE TABLE IF NOT EXISTS app_users (
    firebase_uid TEXT PRIMARY KEY, email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('manager','recorder')),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await ensureSecurityEventSchema(database);
  // Identity schema (including the #203 `admitted` column) so CLI identity
  // reads work on a database the web app has not ensured yet since deploy.
  for (const sql of MANAGER_IDENTITY_SCHEMA_SQL) await database.query(sql);
  const recordEvent = (event: Parameters<typeof recordSecurityEvent>[1]) => recordSecurityEvent(database, event);
  await database.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
  await database.query('CREATE UNIQUE INDEX IF NOT EXISTS app_users_single_owner_uidx ON app_users (is_owner) WHERE is_owner');
  if (action === 'provision') {
    const manager = await provisionManager(auth, database, uid, { isOwner: isOwnerProvisionFlag(flag) }, recordEvent);
    if (manager.isOwner) {
      // Provisioning captures the advance exceptional-recovery agreement and
      // disclosure (spec 7.2); recovery is gated on this record server-side.
      await ensureOwnerRecoverySchema(database);
      await recordOwnerRecoveryAgreement(database, manager.uid, { recordedBy: 'provisioning-cli' });
    }
    console.log(`Provisioned manager role for ${manager.email} (${manager.uid})${manager.isOwner ? ' as designated owner' : ''}`);
  } else if (action === 'revoke') {
    const manager = await revokeManager(database, uid, recordEvent);
    console.log(`Revoked manager role for ${manager.email} (${manager.uid})`);
  } else if (action === 'attach-master') {
    // Offline operator handoff (issue #123): the file holds only the
    // ciphertext master-recovery envelope created in the owner browser while
    // the operator was present. The raw master recovery key never enters
    // this process, the database, or server configuration.
    await ensureOwnerRecoverySchema(database);
    const parsed = JSON.parse(await readFile(flag!, 'utf8')) as { masterEnvelope?: unknown } & Record<string, unknown>;
    const envelope = parsed.masterEnvelope ?? parsed;
    const identity = await attachOwnerMasterRecoveryEnvelope(database, uid, envelope, { recordedBy: 'provisioning-cli' });
    console.log(`Attached master recovery envelope to owner identity ${identity.managerIdentityId} (key ${identity.keyId})`);
    console.log(JSON.stringify(await getOwnerBootstrapStatus(database, uid)));
  } else if (action === 'verify-owner') {
    await ensureOwnerRecoverySchema(database);
    const status = await verifyOwnerBootstrap(database, uid, 'provisioning-cli');
    console.log(`Owner bootstrap complete for ${uid} (key ${status.keyId}, agreement ${status.agreementDisclosureVersion})`);
    console.log(JSON.stringify(status));
  } else if (action === 'reconcile-owner') {
    await ensureOwnerRecoverySchema(database);
    const result = await reconcileLegacyOwner(database, uid, 'provisioning-cli');
    console.log(`Reconciled legacy owner ${uid}: owner flag ${result.flagFixed ? 'fixed' : 'already correct'}, identity ${result.needsIdentity ? 'still needs setup' : 'present'}`);
    console.log(JSON.stringify(result.status));
  } else {
    const recorder = await verifyRecorderBootstrapState(database, uid);
    console.log(`Recorder bootstrap verified for ${recorder.uid}: role=${recorder.role}, active=${recorder.active}`);
  }
} finally { await database.end(); }
