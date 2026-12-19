// Local Firebase Auth emulator auto-population (#136 harness).
//
// The Auth emulator starts empty on every boot (in-memory, no import
// file), while app_users in Postgres persists. Without this sync the
// persisted accounts cannot sign in after a restart. This script
// mirrors every app_users row into the emulator with the SAME uid, a
// known dummy password (<localpart>-test-password), and the role
// custom claim re-stamped, so sign-in works immediately on each run.
//
// Invoked automatically at app container startup from compose.yaml
// (before `npm run dev`). It is a no-op when FIREBASE_AUTH_EMULATOR_HOST
// is unset (the default fake-provider stack) and refuses non-local
// emulator hosts. Can also be run manually: npm run mock:sync-auth.
import dns from 'node:dns/promises';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import pg from 'pg';
import { provisionManager } from '../server/manager-provisioning.js';

const OWNER = { uid: 'owner', email: 'owner@example.test' };
const MANAGER2 = { uid: 'manager2', email: 'manager2@example.test' };

function passwordFor(email: string): string {
  return `${email.split('@')[0]}-test-password`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type DbAccount = {
  firebase_uid: string;
  email: string;
  role: string;
  active: boolean;
  is_owner: boolean;
};

function isLocalEmulatorHost(host: string): boolean {
  const name = host.split(':')[0].toLowerCase();
  return name === 'localhost' || name === '127.0.0.1' || name.includes('emulator');
}

// The emulator container reinstalls firebase-tools on each boot, so it
// can take a minute to accept connections. Wait for it, but bail early
// when the hostname never resolves (emulator service not running).
async function waitForEmulator(auth: Auth, host: string): Promise<boolean> {
  const hostname = host.split(':')[0];
  const deadline = Date.now() + 150_000;
  let unresolvableSince: number | null = null;
  while (Date.now() < deadline) {
    try {
      await dns.lookup(hostname);
      unresolvableSince = null;
    } catch {
      unresolvableSince ??= Date.now();
      if (Date.now() - unresolvableSince > 20_000) {
        console.warn(`[mock-auth-sync] emulator host ${hostname} does not resolve; skipping sync`);
        return false;
      }
    }
    try {
      await auth.listUsers(1);
      return true;
    } catch {
      // Emulator not accepting connections yet.
    }
    await sleep(3_000);
  }
  console.warn('[mock-auth-sync] emulator did not become ready in time; skipping sync');
  return false;
}

type EnsureResult = { uid: string; created: boolean } | null;

// Ensure an auth user exists with exactly this uid and email, with a
// known dummy password. Returns null (with a warning) on uid/email
// conflicts, which need manual cleanup in the emulator UI.
async function ensureUser(auth: Auth, uid: string, email: string): Promise<EnsureResult> {
  const byUid = await auth.getUser(uid).catch(() => null);
  if (byUid) {
    if (byUid.email !== email) {
      console.warn(`[mock-auth-sync] uid ${uid} belongs to ${byUid.email}, not ${email}; skipping`);
      return null;
    }
    await auth.updateUser(uid, { password: passwordFor(email) });
    return { uid, created: false };
  }
  const byEmail = await auth.getUserByEmail(email).catch(() => null);
  if (byEmail) {
    console.warn(`[mock-auth-sync] ${email} already exists with uid ${byEmail.uid}, not ${uid}; skipping`);
    return null;
  }
  const created = await auth.createUser({ uid, email, password: passwordFor(email) });
  return { uid: created.uid, created: true };
}

async function syncAccount(auth: Auth, row: DbAccount): Promise<void> {
  const result = await ensureUser(auth, row.firebase_uid, row.email);
  if (!result) return;
  // Custom claims do not survive an emulator restart; re-stamp the role
  // the client reads for enrollment routing (#134).
  await auth.setCustomUserClaims(result.uid, { role: row.role });
  console.log(
    `[mock-auth-sync] ${result.created ? 'created' : 'synced'} ${row.email} uid=${result.uid} ` +
      `role=${row.role} owner=${row.is_owner} password=${passwordFor(row.email)}`,
  );
}

async function ensureManager2(auth: Auth): Promise<void> {
  const result = await ensureUser(auth, MANAGER2.uid, MANAGER2.email);
  if (result) {
    console.log(`[mock-auth-sync] ${result.created ? 'created' : 'synced'} ${MANAGER2.email} uid=${result.uid} (unprovisioned until mock:appoint)`);
  }
}

async function main(): Promise<void> {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (!host) {
    console.log('[mock-auth-sync] FIREBASE_AUTH_EMULATOR_HOST unset; skipping (not emulator mode)');
    return;
  }
  if (!isLocalEmulatorHost(host)) {
    console.error(`[mock-auth-sync] refusing non-local emulator host ${host}`);
    process.exitCode = 1;
    return;
  }

  const app = getApps()[0] ?? initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID ?? 'demo-templog' });
  const auth = getAuth(app);
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5438/templog',
  });
  try {
    if (!(await waitForEmulator(auth, host))) return;

    await pool.query(`CREATE TABLE IF NOT EXISTS app_users (
      firebase_uid TEXT PRIMARY KEY, email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('manager','recorder')),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      is_owner BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    const { rows } = await pool.query<DbAccount>(
      'SELECT firebase_uid, email, role, active, is_owner FROM app_users ORDER BY email',
    );

    if (rows.length === 0) {
      console.log('[mock-auth-sync] no app_users yet; bootstrapping owner + manager2 (fresh database)');
      const owner = await ensureUser(auth, OWNER.uid, OWNER.email);
      if (!owner) throw new Error('could not create owner auth user');
      await provisionManager(auth, pool, owner.uid, { isOwner: true });
      console.log(`[mock-auth-sync] provisioned owner ${OWNER.email} uid=${owner.uid} password=${passwordFor(OWNER.email)}`);
      await ensureManager2(auth);
      return;
    }

    for (const row of rows) await syncAccount(auth, row);
    if (!rows.some((row) => row.email === MANAGER2.email)) await ensureManager2(auth);
    console.log(`[mock-auth-sync] done: ${rows.length} account(s) mirrored into the auth emulator`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[mock-auth-sync] failed (app will still start):', error);
  process.exitCode = 1;
});
