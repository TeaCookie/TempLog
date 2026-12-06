import pg from 'pg';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { provisionManager, revokeManager } from './manager-provisioning.js';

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
    const manager = await provisionManager(auth, database, uid);
    console.log(`Provisioned manager role for ${manager.email} (${manager.uid})`);
  } else {
    const manager = await revokeManager(database, uid);
    console.log(`Revoked manager role for ${manager.email} (${manager.uid})`);
  }
} finally { await database.end(); }
