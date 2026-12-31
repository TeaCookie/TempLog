// Local mock for the issue #202 incident, rewritten for the #203 fix:
// identity creation/provisioning no longer changes the recorder-visible
// set, so the incident sequence keeps recorder trust at every step. Only
// an owner-signed directory publish changes the offered set, atomically
// flipping `admitted` for exactly the listed identities.
//
//   npm run mock:issue202            (setup) owner + main manager identities,
//                                      owner signing key, publish directory
//                                      v1 listing both (admission) -> recorder
//                                      check PASS; then CLI-provision a spectator
//                                      manager + identity (unadmitted) -> recorder
//                                      check still PASS (the #203 fix; pre-#203 FAIL).
//   npm run mock:issue202 publish    owner publishes the current full set:
//                                      admits everyone listed (and unadmits
//                                      everyone else); recorder check PASS
//                                      with the directory = offered set.
//   npm run mock:issue202 deactivate revoke the spectator (same code path as
//                                      `npm run manager:access -- revoke`) ->
//                                      account inactive drops out of the offered
//                                      set, so a stale directory listing them
//                                      reads BROKEN until the next publish.
//   npm run mock:issue202 reactivate re-provision the spectator -> identity
//                                      still unadmitted, recorder check PASS.
//   npm run mock:issue202 check      recorder-verification verdict only.
//   npm run mock:issue202 status     accounts/identities (incl. admitted)/verdict.
//
// Suggested lifecycle: setup -> publish (spectator admitted) -> deactivate
// (BROKEN until republish) -> publish (spectator excluded + unadmitted) ->
// reactivate (PASS, unadmitted) -> publish (admitted again).
//
// Requires the emulator stack (`docker compose --profile emulator up`) and a
// LOCAL database (default postgres://templog:templog@localhost:5438/templog).
// Refuses non-local DB hosts. The owner signing private key is kept in
// $TEMP/templog-mock-202/ so repeat setups reuse the stored signing key.
process.env.FIREBASE_AUTH_EMULATOR_HOST ??= 'localhost:9099';

import { constants, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import pg from 'pg';
import { provisionManager, revokeManager } from '../server/manager-provisioning.js';
import { computeKeyId } from '../server/manager-identities.js';
import {
  canonicalManagerDirectory,
  parseManagerDirectory,
  verifyManagerDirectorySignature,
  type DirectoryManager,
} from '../server/owner-directory.js';

const API = process.env.MOCK_API_BASE ?? 'http://localhost:3001';
const DB_URL = process.env.DATABASE_URL ?? 'postgres://templog:templog@localhost:5438/templog';
const SPECTATOR_EMAIL = 'spectator@example.test';
const MODE = process.argv[2] ?? 'setup';
if (!['setup', 'check', 'deactivate', 'reactivate', 'status', 'publish'].includes(MODE)) {
  throw new Error(`Unknown mode "${MODE}" (expected setup | publish | check | deactivate | reactivate | status)`);
}
const dbHost = new URL(DB_URL).hostname;
if (dbHost !== 'localhost' && dbHost !== '127.0.0.1') {
  throw new Error(`refusing non-local database host ${dbHost} (mock is localhost-only)`);
}

const app = getApps()[0] ?? initializeApp({ projectId: 'demo-templog' });
const auth: Auth = getAuth(app);
const pool = new pg.Pool({ connectionString: DB_URL });

const OWNER = { email: 'owner@example.test', password: 'owner-test-password' };
const MAIN = { email: 'manager@example.test', password: 'manager-test-password' };
const RECORDER = { email: 'recorder@example.test', password: 'recorder-test-password' };
const SPECTATOR = { email: SPECTATOR_EMAIL, password: 'spectator-test-password' };

async function ensureAuthUser(email: string, password: string): Promise<string> {
  try {
    return (await auth.getUserByEmail(email)).uid;
  } catch {
    const created = await auth.createUser({ email, password });
    console.log(`created emulator user ${email} (${created.uid})`);
    return created.uid;
  }
}

const EMULATOR_V1 = 'http://localhost:9099/identitytoolkit.googleapis.com/v1';
const EMULATOR_V2 = 'http://localhost:9099/identitytoolkit.googleapis.com/v2';

async function emulatorPost(base: string, path: string, body: unknown): Promise<any> {
  const response = await fetch(`${base}/${path}?key=demo-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = await response.json().catch(() => ({})) as any;
  if (!response.ok) throw new Error(`${path} failed (${response.status}): ${parsed?.error?.message ?? 'unknown'}`);
  return parsed;
}

async function fetchEmulatorCode(sessionInfo: string): Promise<string> {
  // Mock-only plumbing: read the code the emulator just "sent" for this session.
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch('http://localhost:9099/emulator/v1/projects/demo-templog/verificationCodes', {
      headers: { Authorization: 'Bearer owner' },
    });
    const body = await response.json().catch(() => ({})) as any;
    const match = [...(body.verificationCodes ?? [])].reverse().find((c: any) => c.sessionInfo === sessionInfo);
    if (match?.code) return match.code;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('timed out waiting for emulator verification code');
}

/** Deterministic mock phone per account, persisted across runs in $TEMP. */
function mockPhoneFor(email: string): string {
  const dir = join(tmpdir(), 'templog-mock-202');
  const file = join(dir, 'phones.json');
  let phones: Record<string, string> = {};
  try { phones = JSON.parse(readFileSync(file, 'utf8')); } catch { phones = {}; }
  if (!phones[email]) {
    phones[email] = '+15550001' + String([...email].reduce((n, c) => n + c.charCodeAt(0), 0) % 100).padStart(2, '0');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(phones, null, 1));
  }
  return phones[email];
}

function tokenSecondFactor(idToken: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString()) as any;
    return payload.firebase?.sign_in_second_factor;
  } catch { return undefined; }
}

/**
 * Sign in against the Auth emulator and complete SMS MFA, because the API
 * only accepts ID tokens whose second factor is phone (server/auth.ts).
 * First sign-in enrolls a mock phone number; later sign-ins assert it.
 * Email verification is stamped via the Admin SDK (mock users start
 * unverified, and the emulator refuses MFA enrollment before that).
 */
async function signIn(email: string, password: string): Promise<string> {
  const user = await auth.getUserByEmail(email);
  if (!user.emailVerified) await auth.updateUser(user.uid, { emailVerified: true });
  const first = await emulatorPost(EMULATOR_V1, 'accounts:signInWithPassword', {
    email, password, returnSecureToken: true,
  });
  if (first.idToken && tokenSecondFactor(first.idToken) === 'phone') {
    await announceRecorderSignIn(email, first.idToken);
    return first.idToken;
  }
  if (first.idToken) {
    const phoneNumber = mockPhoneFor(email);
    const start = await emulatorPost(EMULATOR_V2, 'accounts/mfaEnrollment:start', {
      idToken: first.idToken,
      phoneEnrollmentInfo: { phoneNumber, recaptchaToken: 'dummy' },
    });
    const sessionInfo = start.phoneSessionInfo?.sessionInfo;
    const code = await fetchEmulatorCode(sessionInfo);
    const enrolled = await emulatorPost(EMULATOR_V2, 'accounts/mfaEnrollment:finalize', {
      idToken: first.idToken,
      phoneVerificationInfo: { sessionInfo, code },
    });
    console.log(`enrolled mock SMS MFA for ${email}`);
    await announceRecorderSignIn(email, enrolled.idToken);
    return enrolled.idToken;
  }
  if (first.mfaPendingCredential) {
    // Emulator mfaInfo: [{ mfaEnrollmentId, phoneInfo: "+*******1111" }] — the
    // number is masked, so assert with the mock number recorded at enrollment.
    const factor = (first.mfaInfo ?? [])[0];
    const factorId = factor?.mfaEnrollmentId ?? factor?.factorId;
    const phoneNumber = mockPhoneFor(email);
    if (!factorId) throw new Error(`no phone factor offered for ${email}`);
    const start = await emulatorPost(EMULATOR_V2, 'accounts/mfaSignIn:start', {
      mfaPendingCredential: first.mfaPendingCredential,
      mfaEnrollmentId: factorId,
      phoneSignInInfo: { phoneNumber, recaptchaToken: 'dummy' },
    });
    const sessionInfo = start.phoneResponseInfo?.sessionInfo;
    const code = await fetchEmulatorCode(sessionInfo);
    const asserted = await emulatorPost(EMULATOR_V2, 'accounts/mfaSignIn:finalize', {
      mfaPendingCredential: first.mfaPendingCredential,
      mfaEnrollmentId: factorId,
      phoneVerificationInfo: { sessionInfo, code },
    });
    await announceRecorderSignIn(email, asserted.idToken);
    return asserted.idToken;
  }
  throw new Error(`sign-in failed for ${email}: no idToken or MFA challenge returned`);
}

/**
 * Mirror the browser client's login-event report for the recorder: the
 * server stamps the SMS auth_time as the single active recorder session,
 * and requests carrying any other stamp are rejected (401). Without this,
 * a fresh emulator boot's recorder token never matches the stored stamp.
 */
async function announceRecorderSignIn(email: string, token: string): Promise<void> {
  if (email !== RECORDER.email) return;
  const response = await fetch(`${API}/api/auth/login-event`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => null);
  if (response && !response.ok) {
    console.log(`warning: recorder login-event returned ${response.status} (continuing)`);
  }
}

async function api(token: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

const dummyEnvelope = () => ({
  encryptedPrivateKey: 'A'.repeat(200),
  salt: 'A'.repeat(22),
  iv: 'A'.repeat(16),
  kdfIterations: 600000,
});

/** Ensure a manager cryptographic identity exists via the real API; return its directory entry. */
async function ensureIdentity(token: string, label: string): Promise<DirectoryManager> {
  const own = await api(token, '/api/readings/manager-identity');
  if (own.status === 200 && own.body?.identity) {
    console.log(`${label} identity exists: ${own.body.identity.managerIdentityId} key ${own.body.identity.keyId.slice(0, 12)}… admitted=${own.body.identity.admitted}`);
    return { managerIdentityId: own.body.identity.managerIdentityId, keyId: own.body.identity.keyId };
  }
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const env = dummyEnvelope();
  const created = await api(token, '/api/readings/manager-identity', {
    method: 'PUT',
    body: JSON.stringify({
      publicKeyPem,
      ...env,
      recoveryEncryptedPrivateKey: env.encryptedPrivateKey,
      recoverySalt: env.salt,
      recoveryIv: env.iv,
      recoveryKdfIterations: env.kdfIterations,
    }),
  });
  if (created.status !== 201) throw new Error(`${label} identity create failed: ${created.status} ${JSON.stringify(created.body)}`);
  console.log(`${label} identity created: ${created.body.identity.managerIdentityId} key ${created.body.identity.keyId.slice(0, 12)}… admitted=${created.body.identity.admitted}`);
  return { managerIdentityId: created.body.identity.managerIdentityId, keyId: created.body.identity.keyId };
}

function loadOrCreateSigningKey(): { publicKeyPem: string; privateKeyPem: string; keyId: string } {
  const dir = join(tmpdir(), 'templog-mock-202');
  const file = join(dir, 'signing-key.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const stored = { publicKeyPem, privateKeyPem, keyId: computeKeyId(publicKeyPem) };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(stored));
  console.log(`generated owner signing key, saved to ${file}`);
  return stored;
}

const prefix = (m: DirectoryManager) => `${m.managerIdentityId.slice(0, 8)}…/${m.keyId.slice(0, 8)}…`;

/** Replicates recorder-side verification: pinned signing key, PSS signature, exact set equality. */
async function recorderCheck(token: string): Promise<boolean> {
  const signing = await api(token, '/api/readings/owner-signing-key');
  const directoryRes = await api(token, '/api/readings/manager-directory');
  const offeredRes = await api(token, '/api/readings/public-key');
  console.log('\n--- recorder verification ---');
  if (signing.status !== 200 || directoryRes.status !== 200 || offeredRes.status !== 200) {
    console.log(`fetch failed: signing=${signing.status} directory=${directoryRes.status} public-key=${offeredRes.status}`);
    console.log('VERDICT: BROKEN (cannot load trust material)');
    return false;
  }
  const parsed = parseManagerDirectory(directoryRes.body.directory);
  if (!parsed) { console.log('VERDICT: BROKEN (directory unparsable)'); return false; }
  const sigOk = directoryRes.body.signingKeyId === signing.body.keyId
    && verifyManagerDirectorySignature(signing.body.publicKeyPem, directoryRes.body.directory, directoryRes.body.signature);
  const offered: DirectoryManager[] = offeredRes.body.managers;
  const setOk = canonicalManagerDirectory(parsed.version, offered) === directoryRes.body.directory;
  console.log(`directory v${parsed.version}: [${parsed.managers.map(prefix).join(', ')}]`);
  console.log(`offered managers:    [${offered.map(prefix).join(', ')}]`);
  console.log(`signature valid: ${sigOk} | set matches directory: ${setOk}`);
  console.log(`VERDICT: ${sigOk && setOk ? 'TRUST OK' : 'BROKEN'}`);
  return sigOk && setOk;
}

async function spectatorUid(): Promise<string> {
  const { rows } = await pool.query<{ firebase_uid: string }>(
    'SELECT firebase_uid FROM app_users WHERE email = $1', [SPECTATOR_EMAIL]);
  if (!rows[0]) throw new Error('spectator account not found — run setup first');
  return rows[0].firebase_uid;
}

async function printStatus(): Promise<void> {
  const users = await pool.query(
    'SELECT email, role, active, is_owner, left(firebase_uid, 8) AS uid_prefix FROM app_users ORDER BY email');
  console.log('\napp_users:');
  for (const r of users.rows) console.log(`  ${r.email} role=${r.role} active=${r.active} owner=${r.is_owner} uid=${r.uid_prefix}…`);
  const identities = await pool.query(
    `SELECT left(firebase_uid, 8) AS uid_prefix, status, is_owner, admitted, left(key_id, 8) AS key_prefix, created_at
     FROM manager_identities ORDER BY created_at`).catch(() => ({ rows: [] }));
  console.log('manager_identities:');
  for (const r of identities.rows) console.log(`  uid=${r.uid_prefix}… status=${r.status} owner=${r.is_owner} admitted=${r.admitted} key=${r.key_prefix}… created=${r.created_at}`);
}

/**
 * Publish the owner full set as the next signed directory (#203): built from
 * the owner-only /public-key/all listing, so publishing is the admission
 * decision — listed identities become admitted, unlisted current ones become
 * unadmitted, atomically with the directory row. No-op when the latest
 * directory already lists exactly the full set.
 */
async function publishFullSet(ownerToken: string): Promise<void> {
  const signingKey = loadOrCreateSigningKey();
  const full = await api(ownerToken, '/api/readings/public-key/all');
  if (full.status !== 200) {
    throw new Error(`full-set listing failed: ${full.status} ${JSON.stringify(full.body)}`);
  }
  const managers: DirectoryManager[] = full.body.managers;
  const latest = await api(ownerToken, '/api/readings/manager-directory');
  const latestParsed = latest.status === 200 ? parseManagerDirectory(latest.body.directory) : null;
  if (latestParsed
    && canonicalManagerDirectory(latestParsed.version, latestParsed.managers)
      === canonicalManagerDirectory(latestParsed.version, managers)) {
    console.log(`manager directory v${latestParsed.version} already matches the full manager set`);
    return;
  }
  const version = latestParsed ? latestParsed.version + 1 : 1;
  const canonical = canonicalManagerDirectory(version, managers);
  const signature = sign('RSA-SHA256', Buffer.from(canonical, 'utf8'), {
    key: signingKey.privateKeyPem,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64url');
  const put = await api(ownerToken, '/api/readings/manager-directory', {
    method: 'PUT',
    body: JSON.stringify({ version, directory: canonical, signature }),
  });
  if (put.status !== 201) throw new Error(`directory PUT failed: ${put.status} ${JSON.stringify(put.body)}`);
  console.log(`published manager directory v${version} (${managers.length} managers) — admission flips atomically with this publish`);
}

async function setup(): Promise<void> {
  const ownerUid = await ensureAuthUser(OWNER.email, OWNER.password);
  await provisionManager(auth, pool, ownerUid, { isOwner: true });
  const mainUid = await ensureAuthUser(MAIN.email, MAIN.password);
  await provisionManager(auth, pool, mainUid);
  const recorderUid = await ensureAuthUser(RECORDER.email, RECORDER.password);
  await pool.query(
    `INSERT INTO app_users (firebase_uid, email, role, active) VALUES ($1,$2,'recorder',TRUE)
     ON CONFLICT (firebase_uid) DO UPDATE SET email=EXCLUDED.email, role='recorder', active=TRUE, updated_at=NOW()`,
    [recorderUid, RECORDER.email]);
  const specUid = await ensureAuthUser(SPECTATOR.email, SPECTATOR.password);
  // Start clean: spectator account/identity must not pollute the v1 directory.
  await revokeManager(pool, specUid).catch(() => undefined);

  const ownerToken = await signIn(OWNER.email, OWNER.password);
  const mainToken = await signIn(MAIN.email, MAIN.password);
  const recorderToken = await signIn(RECORDER.email, RECORDER.password);
  await ensureIdentity(ownerToken, 'owner');
  await ensureIdentity(mainToken, 'main manager');

  const signingKey = loadOrCreateSigningKey();
  const putSigning = await api(ownerToken, '/api/readings/owner-signing-key', {
    method: 'PUT',
    body: JSON.stringify({ publicKeyPem: signingKey.publicKeyPem, keyId: signingKey.keyId, ...dummyEnvelope() }),
  });
  if (putSigning.status !== 201 && putSigning.status !== 409) {
    throw new Error(`owner signing key PUT failed: ${putSigning.status} ${JSON.stringify(putSigning.body)}`);
  }
  const ownSigning = await api(ownerToken, '/api/readings/owner-signing-key/own');
  if (ownSigning.body?.keyId !== signingKey.keyId) {
    throw new Error('stored owner signing key differs from local key file — delete $TEMP/templog-mock-202 or reset the mock DB volume');
  }
  console.log(`owner signing key ready (${signingKey.keyId.slice(0, 12)}…)`);

  // Publish from the owner full set (#203), not the offered set: the main
  // manager's fresh identity is unadmitted until this publish lists them.
  await publishFullSet(ownerToken);

  console.log('\n== baseline (owner + main manager only) ==');
  await recorderCheck(recorderToken);

  // The incident sequence: CLI-provision the spectator, they sign in and
  // create an identity. Pre-#203 this instantly broke recorder trust; now
  // the identity is unadmitted and the offered set is unchanged.
  await provisionManager(auth, pool, specUid);
  console.log('\nprovisioned spectator manager via CLI-equivalent provisionManager()');
  const spectatorToken = await signIn(SPECTATOR.email, SPECTATOR.password);
  await ensureIdentity(spectatorToken, 'spectator');

  console.log('\n== incident state (spectator identity added, directory stale) ==');
  console.log('expected now: TRUST OK — the spectator identity is unadmitted, so the offered set is unchanged.');
  await recorderCheck(recorderToken);
  await printStatus();
  console.log('\nNext: `npm run mock:issue202 publish` to admit the spectator, or `deactivate` to remove them.');
}

async function main(): Promise<void> {
  if (MODE === 'setup') { await setup(); return; }
  const recorderToken = await signIn(RECORDER.email, RECORDER.password).catch(async () => {
    // Emulator may have restarted empty; re-mirror accounts then retry once.
    await ensureAuthUser(RECORDER.email, RECORDER.password);
    return signIn(RECORDER.email, RECORDER.password);
  });
  if (MODE === 'check') { await recorderCheck(recorderToken); return; }
  if (MODE === 'status') { await printStatus(); await recorderCheck(recorderToken); return; }
  if (MODE === 'publish') {
    const ownerToken = await signIn(OWNER.email, OWNER.password);
    await publishFullSet(ownerToken);
    await printStatus();
    await recorderCheck(recorderToken);
    return;
  }
  const uid = await spectatorUid();
  if (MODE === 'deactivate') {
    const revoked = await revokeManager(pool, uid);
    console.log(`deactivated spectator ${revoked.email} (app_users.active=FALSE; identity row untouched)`);
  } else {
    const provisioned = await provisionManager(auth, pool, uid);
    console.log(`re-provisioned spectator ${provisioned.email} (app_users.active=TRUE)`);
  }
  await printStatus();
  await recorderCheck(recorderToken);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => pool.end());
