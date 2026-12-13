import pg from 'pg';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { provisionManager, revokeManager } from './manager-provisioning.js';
import { ensureSecurityEventSchema, recordSecurityEvent } from './security-events.js';
import { ensureOwnerRecoverySchema, recordOwnerRecoveryAgreement } from './owner-recovery.js';

const { Pool } = pg;
const [action, uid, flag] = process.argv.slice(2);
if (!['provision','revoke'].includes(action) || !uid || (flag !== undefined && flag !== '--owner')) {
  throw new Error('Usage: npm run manager:access -- <provision|revoke> <firebase-uid> [--owner]');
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
  const recordEvent = (event: Parameters<typeof recordSecurityEvent>[1]) => recordSecurityEvent(database, event);
  await database.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE');
  await database.query('CREATE UNIQUE INDEX IF NOT EXISTS app_users_single_owner_uidx ON app_users (is_owner) WHERE is_owner');
  if (action === 'provision') {
    const manager = await provisionManager(auth, database, uid, { isOwner: flag === '--owner' }, recordEvent);
    if (manager.isOwner) {
      // Provisioning captures the advance exceptional-recovery agreement and
      // disclosure (spec 7.2); recovery is gated on this record server-side.
      await ensureOwnerRecoverySchema(database);
      await recordOwnerRecoveryAgreement(database, manager.uid, { recordedBy: 'provisioning-cli' });
    }
    console.log(`Provisioned manager role for ${manager.email} (${manager.uid})${manager.isOwner ? ' as designated owner' : ''}`);
  } else {
    const manager = await revokeManager(database, uid, recordEvent);
    console.log(`Revoked manager role for ${manager.email} (${manager.uid})`);
  }
} finally { await database.end(); }
