import pg from 'pg';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const { Pool } = pg;
const [action, uid] = process.argv.slice(2);
if (!['provision','revoke'].includes(action) || !uid) {
  throw new Error('Usage: npm run manager:access -- <provision|revoke> <firebase-uid>');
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
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  if (action === 'provision') {
    const identity = await auth.getUser(uid);
    if (!identity.email || identity.disabled) throw new Error('Firebase identity must have an email and be enabled');
    await database.query(`INSERT INTO app_users (firebase_uid,email,role,active) VALUES ($1,$2,'manager',TRUE)
      ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='manager', active=TRUE, updated_at=NOW()`,
      [identity.uid, identity.email]);
    console.log(`Provisioned manager role for ${identity.email} (${identity.uid})`);
  } else {
    const result = await database.query(`UPDATE app_users SET active=FALSE, updated_at=NOW()
      WHERE firebase_uid=$1 AND role='manager' AND active=TRUE RETURNING email`, [uid]);
    if (!result.rowCount) throw new Error('No active manager assignment found for this UID');
    console.log(`Revoked manager role for ${result.rows[0].email} (${uid})`);
  }
} finally { await database.end(); }
