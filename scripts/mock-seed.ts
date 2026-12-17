// Local Firebase-emulator seed for the #136 onboarding UI test.
//
//   npm run mock:seed     create owner + manager2 auth users in the
//                         emulator; provision the owner (designated
//                         owner, role claim stamped). Manager2 stays
//                         unprovisioned until the appoint step.
//   npm run mock:appoint  provision manager2 as a manager (the
//                         "owner appoints a new manager" step — a
//                         provisioning-CLI action in production too).
//   npm run mock:seed status   print emulator users + app_users rows.
//
// Requires the emulator profile running (`docker compose --profile
// emulator up`) and DATABASE_URL pointing at the Compose DB
// (postgres://templog:templog@localhost:5438/templog by default).
// Localhost/dummy credentials only — refuse non-local emulator hosts.
process.env.FIREBASE_AUTH_EMULATOR_HOST ??= 'localhost:9099';

import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import pg from 'pg';
import { provisionManager } from '../server/manager-provisioning.js';

const OWNER = { email: 'owner@example.test', password: 'owner-test-password' };
const MANAGER2 = { email: 'manager2@example.test', password: 'manager2-test-password' };

const app = getApps()[0] ?? initializeApp({ projectId: 'demo-templog' });
const auth = getAuth(app);
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5438/templog',
});

async function ensureAuthUser(email: string, password: string): Promise<string> {
  try {
    return (await auth.getUserByEmail(email)).uid;
  } catch {
    const created = await auth.createUser({ email, password });
    console.log(`created emulator user ${email} (${created.uid})`);
    return created.uid;
  }
}

async function printStatus(): Promise<void> {
  for (const account of [OWNER, MANAGER2]) {
    try {
      const user = await auth.getUserByEmail(account.email);
      console.log(`emulator user ${account.email}: uid=${user.uid} emailVerified=${user.emailVerified} disabled=${user.disabled}`);
    } catch {
      console.log(`emulator user ${account.email}: MISSING`);
    }
  }
  const rows = await pool.query<{ firebase_uid: string; email: string; role: string; active: boolean; is_owner: boolean }>(
    'SELECT firebase_uid, email, role, active, is_owner FROM app_users ORDER BY email',
  ).catch(() => ({ rows: [] as Array<{ firebase_uid: string; email: string; role: string; active: boolean; is_owner: boolean }> }));
  for (const row of rows.rows) {
    console.log(`app_users ${row.email}: role=${row.role} active=${row.active} isOwner=${row.is_owner} uid=${row.firebase_uid}`);
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? 'seed';
  await pool.query(`CREATE TABLE IF NOT EXISTS app_users (
    firebase_uid TEXT PRIMARY KEY, email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('manager','recorder')),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS app_users_single_owner_uidx ON app_users (is_owner) WHERE is_owner');

  if (mode === 'status') {
    await printStatus();
    return;
  }
  if (mode === 'appoint') {
    const uid = await ensureAuthUser(MANAGER2.email, MANAGER2.password);
    const manager = await provisionManager(auth, pool, uid);
    console.log(`appointed manager ${manager.email} (${manager.uid}); role claim stamped. They can now onboard at the sign-in screen.`);
    await printStatus();
    return;
  }
  if (mode !== 'seed') throw new Error(`Unknown mode "${mode}" (expected seed | appoint | status)`);

  const ownerUid = await ensureAuthUser(OWNER.email, OWNER.password);
  const owner = await provisionManager(auth, pool, ownerUid, { isOwner: true });
  console.log(`provisioned designated owner ${owner.email} (${owner.uid}); role claim stamped.`);
  await ensureAuthUser(MANAGER2.email, MANAGER2.password);
  console.log('manager2 auth user exists but is NOT provisioned yet — run `npm run mock:appoint` for the appointment step.');
  await printStatus();
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => pool.end());
