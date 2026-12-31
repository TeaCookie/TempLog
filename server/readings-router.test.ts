import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { createFakeAuthService } from './auth.js';
import { computeKeyId } from './manager-identities.js';
import { canonicalManagerDirectory } from './owner-directory.js';

process.env.NODE_ENV = 'test';

type FakeUser = { role: string; active: boolean; isOwner: boolean };
const users = new Map<string, FakeUser>();
const recorderStamps = new Map<string, number>();
const identities: Array<Record<string, unknown>> = [];
const operations = new Map<string, Record<string, unknown>>();
const securityEvents: Array<{ actor_uid: string; action: string; outcome: string; created_at: Date }> = [];
const signingKeys: Array<Record<string, unknown>> = [];
const managerDirectories: Array<Record<string, unknown>> = [];

const database = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE') || sql.includes('CREATE INDEX') || sql.includes('CREATE UNIQUE INDEX')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM admin_key_vault')) return { rows: [], rowCount: 0 };
    // #203 startup backfill: recomputes admitted from the latest directory
    // + owner invariant against persistent rows; this fake's rows carry
    // their admitted flag from insert/publish, so the backfill is a no-op.
    if (sql.includes('UPDATE manager_identities mi')) return { rows: [], rowCount: 0 };
    if (sql.includes('SET admitted = $1')) {
      const row = identities.find(item => item.id === values[1] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      row.admitted = values[0] === true;
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO security_events')) {
      const [actor_uid, , action, outcome] = values as string[];
      securityEvents.push({ actor_uid, action, outcome, created_at: new Date() });
      return { rows: [{ id: 'evt' }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM security_events')) {
      const [actorUid, action, windowStart] = values as string[];
      const startMs = new Date(windowStart).getTime();
      const inWindow = securityEvents.filter(event =>
        event.actor_uid === actorUid && event.action === action &&
        event.outcome === 'allowed' && event.created_at.getTime() >= startMs);
      const oldest = inWindow.length
        ? new Date(Math.min(...inWindow.map(event => event.created_at.getTime())))
        : null;
      return { rows: [{ count: inWindow.length, oldest }], rowCount: 1 };
    }
    if (sql.includes('recovery_encrypted_private_key = $5')) {
      const row = identities.find(item => item.firebase_uid === values[8] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.encrypted_private_key, row.salt, row.iv, row.kdf_iterations,
        row.recovery_encrypted_private_key, row.recovery_salt, row.recovery_iv, row.recovery_kdf_iterations] = values.slice(0, 8);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SET encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.encrypted_private_key, row.salt, row.iv, row.kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SET recovery_encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.recovery_encrypted_private_key, row.recovery_salt, row.recovery_iv, row.recovery_kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      const user = users.get(String(values[0]));
      const valid = user?.active && user.role === 'manager';
      return { rows: valid ? [{ is_owner: user.isOwner }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO app_users')) {
      const uid = String(values[0]);
      const existing = users.get(uid);
      users.set(uid, { role: String(values[2]), active: true, isOwner: existing?.isOwner ?? false });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('active_recorder_auth_time') && sql.includes('UPDATE app_users')) {
      recorderStamps.set(String(values[0]), Number(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM app_users WHERE role = 'manager' AND active = TRUE")) {
      const rows = [...users.entries()]
        .filter(([, user]) => user.active && user.role === 'manager')
        .map(([firebase_uid]) => ({ firebase_uid }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT role') && sql.includes('FROM app_users')) {
      const user = users.get(String(values[0]));
      return user?.active
        ? { rows: [{ role: user.role, is_owner: user.isOwner, active_recorder_auth_time: recorderStamps.get(String(values[0])) ?? null }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO owner_signing_keys')) {
      const [firebase_uid, public_key_pem, key_id, encrypted_private_key, salt, iv, kdf_iterations] = values;
      if (signingKeys.some(row => row.firebase_uid === firebase_uid)) return { rows: [], rowCount: 0 };
      signingKeys.push({ firebase_uid, public_key_pem, key_id, encrypted_private_key, salt, iv, kdf_iterations });
      return { rows: [{ firebase_uid }], rowCount: 1 };
    }
    if (sql.includes('FROM owner_signing_keys') && sql.includes('JOIN app_users')) {
      const row = signingKeys.find(candidate => {
        const user = users.get(String(candidate.firebase_uid));
        return user?.isOwner && user.active;
      });
      return { rows: row ? [{ public_key_pem: row.public_key_pem, key_id: row.key_id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM owner_signing_keys')) {
      const row = signingKeys.find(candidate => candidate.firebase_uid === values[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO manager_directories')) {
      const [id, version, directory, signature, signing_key_id, created_by] = values;
      managerDirectories.push({ id, version, directory, signature, signing_key_id, created_by });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('FROM manager_directories') && sql.includes('MAX(version)')) {
      const v = managerDirectories.reduce((max, row) => Math.max(max, Number(row.version)), 0);
      return { rows: [{ v }], rowCount: 1 };
    }
    if (sql.includes('FROM manager_directories')) {
      const latest = [...managerDirectories].sort((a, b) => Number(b.version) - Number(a.version))[0];
      if (!latest) return { rows: [], rowCount: 0 };
      const signing = signingKeys.find(row => row.key_id === latest.signing_key_id);
      return { rows: [{ ...latest, signing_public_key_pem: signing?.public_key_pem }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO manager_identities')) {
      const [id, firebase_uid, public_key_pem, key_id, is_owner, encrypted, salt, iv, kdf, rEnc, rSalt, rIv, rKdf] = values;
      const row: Record<string, unknown> = {
        id, firebase_uid, public_key_pem, key_id, is_owner, status: 'current',
        admitted: is_owner === true,
        encrypted_private_key: encrypted, salt, iv, kdf_iterations: kdf,
        recovery_encrypted_private_key: rEnc, recovery_salt: rSalt, recovery_iv: rIv, recovery_kdf_iterations: rKdf,
        created_at: new Date(), retired_at: null,
      };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid')) {
      const current = identities.filter(row => row.firebase_uid === values[0] && row.status === 'current');
      const row = current[current.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM manager_identities WHERE id')) {
      const row = identities.find(item => item.id === values[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("FROM manager_identities WHERE status = 'current'")) {
      const rows = identities.filter(row => row.status === 'current');
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO rewrap_operations')) {
      const [id, kind, initiated_by, targets, sessionIds, retire, hashes] = values;
      const row: Record<string, unknown> = {
        id, kind, state: 'prepared', initiated_by,
        target_manager_identity_ids: JSON.parse(String(targets)),
        session_ids: JSON.parse(String(sessionIds)),
        retire_manager_identity_id: retire,
        session_key_hashes: JSON.parse(String(hashes)),
        created_at: new Date(), committed_at: null,
      };
      operations.set(String(id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM rewrap_operations WHERE id')) {
      const row = operations.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    // Issue #144: identity creation advances any pending key reset; none exists here.
    if (sql.includes('manager_key_resets')) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected test query: ${sql}`);
  },
  async connect() {
    return {
      async query(sql: string, values: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        return database.query(sql, values);
      },
      release() { /* no-op */ },
    };
  },
};

const auth = createFakeAuthService({ accounts: [
  { email: 'owner@example.test', password: 'owner-password', role: 'manager' },
  { email: 'second@example.test', password: 'second-password', role: 'manager' },
  { email: 'third@example.test', password: 'third-password', role: 'manager' },
] });
const app = createApp(auth, database as unknown as Pool);
let server: Server;
let baseUrl: string;
before(async () => {
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { token: string }).token;
}

function makeIdentityBody(character: string) {
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: publicKey,
    encryptedPrivateKey: character.repeat(1600),
    salt: character.repeat(22),
    iv: character.repeat(16),
    kdfIterations: 600_000,
    recoveryEncryptedPrivateKey: character.toLowerCase().repeat(1600),
    recoverySalt: character.toLowerCase().repeat(22),
    recoveryIv: character.toLowerCase().repeat(16),
    recoveryKdfIterations: 600_000,
  };
}

const authed = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
const SESSION_1 = '11111111-2222-4333-8444-555555555555';

// Shared owner signing keypair for the directory tests (#138/#203).
const signingKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signingPublicKeyPem = signingKeyPair.publicKey.export({ type: 'spki', format: 'pem' }) as string;
const signingPrivateKeyPem = signingKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const signingKeyId = computeKeyId(signingPublicKeyPem);
function signDirectoryText(text: string): string {
  return sign(
    'RSA-SHA256', Buffer.from(text, 'utf8'),
    { key: signingPrivateKeyPem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
  ).toString('base64url');
}

let ownerToken = '';
let secondToken = '';
let ownerIdentityId = '';
let secondIdentityId = '';

test('managers create their own identity records; public-key offers only admitted managers (#203)', async () => {
  ownerToken = await login('owner@example.test', 'owner-password');
  secondToken = await login('second@example.test', 'second-password');
  // Provisioning flagged the first manager as the designated owner.
  users.get('owner@example.test')!.isOwner = true;

  const ownerBody = makeIdentityBody('A');
  const ownerCreated = await fetch(`${baseUrl}/api/readings/manager-identity`, {
    method: 'PUT', headers: authed(ownerToken), body: JSON.stringify(ownerBody),
  });
  assert.equal(ownerCreated.status, 201);
  const ownerJson = await ownerCreated.json() as { identity: { managerIdentityId: string; keyId: string; isOwner: boolean } };
  ownerIdentityId = ownerJson.identity.managerIdentityId;
  assert.equal(ownerJson.identity.isOwner, true);
  assert.equal(ownerJson.identity.keyId, computeKeyId(ownerBody.publicKeyPem));

  const secondBody = makeIdentityBody('B');
  const secondCreated = await fetch(`${baseUrl}/api/readings/manager-identity`, {
    method: 'PUT', headers: authed(secondToken), body: JSON.stringify(secondBody),
  });
  assert.equal(secondCreated.status, 201);
  const secondJson = await secondCreated.json() as { identity: { managerIdentityId: string; keyId: string; isOwner: boolean; admitted: boolean } };
  secondIdentityId = secondJson.identity.managerIdentityId;
  assert.equal(secondJson.identity.isOwner, false);

  // A second identity for the same manager is rejected.
  const duplicate = await fetch(`${baseUrl}/api/readings/manager-identity`, {
    method: 'PUT', headers: authed(ownerToken), body: JSON.stringify(makeIdentityBody('C')),
  });
  assert.equal(duplicate.status, 409);

  // Own identity fetch returns only the caller's record.
  const own = await fetch(`${baseUrl}/api/readings/manager-identity`, { headers: authed(secondToken) });
  assert.equal(own.status, 200);
  assert.equal(((await own.json()) as { identity: { managerIdentityId: string } }).identity.managerIdentityId, secondIdentityId);

  // #203: identity creation alone does not change the offered set. The
  // owner identity is admitted from creation (genesis invariant); the
  // second manager's fresh identity is unadmitted until a signed-directory
  // publish lists it, so recorders keep seeing exactly {owner}.
  assert.equal(secondJson.identity.admitted, false);
  const publicKeys = await fetch(`${baseUrl}/api/readings/public-key`, { headers: authed(secondToken) });
  assert.equal(publicKeys.status, 200);
  const publicJson = await publicKeys.json() as {
    managers: Array<{ managerIdentityId: string; publicKeyPem: string; keyId: string; isOwner: boolean }>;
  };
  assert.equal(publicJson.managers.length, 1);
  assert.deepEqual(
    publicJson.managers.map(manager => manager.keyId),
    [computeKeyId(ownerBody.publicKeyPem)],
  );
  assert.equal(JSON.stringify(publicJson).includes('encryptedPrivateKey'), false);
});

test('public-key list excludes identities whose manager account is inactive (#138 key stacking)', async () => {
  const second = users.get('second@example.test')!;
  second.active = false;
  try {
    const publicKeys = await fetch(`${baseUrl}/api/readings/public-key`, { headers: authed(ownerToken) });
    assert.equal(publicKeys.status, 200);
    const body = await publicKeys.json() as { managers: Array<{ keyId: string }> };
    assert.equal(body.managers.length, 1);
  } finally {
    second.active = true;
  }
});

test('owner signing key and signed manager directory (#138)', async () => {
  const publicKeyPem = signingPublicKeyPem;
  const keyId = signingKeyId;
  const envelope = {
    encryptedPrivateKey: 'A'.repeat(200),
    salt: 'A'.repeat(22),
    iv: 'A'.repeat(16),
    kdfIterations: 600000,
  };
  const signingBody = JSON.stringify({ publicKeyPem, keyId, ...envelope });
  const putSigningKey = (token: string, body = signingBody) => fetch(`${baseUrl}/api/readings/owner-signing-key`, {
    method: 'PUT', headers: authed(token), body,
  });

  // Only the designated owner creates the signing key; once only.
  assert.equal((await putSigningKey(secondToken)).status, 403);
  assert.equal((await putSigningKey(ownerToken)).status, 201);
  assert.equal((await putSigningKey(ownerToken)).status, 409);
  assert.equal((await putSigningKey(ownerToken, JSON.stringify({ ...envelope, publicKeyPem, keyId: 'F'.repeat(64) }))).status, 400);

  // Public fetch for recorders; own-record fetch is owner-only.
  const publicSigning = await fetch(`${baseUrl}/api/readings/owner-signing-key`, { headers: authed(secondToken) });
  assert.equal(publicSigning.status, 200);
  const publicSigningBody = await publicSigning.json() as { publicKeyPem: string; keyId: string };
  assert.equal(publicSigningBody.keyId, keyId);
  assert.equal(publicSigningBody.publicKeyPem, publicKeyPem);
  assert.equal((await fetch(`${baseUrl}/api/readings/owner-signing-key/own`, { headers: authed(secondToken) })).status, 403);
  const ownSigning = await fetch(`${baseUrl}/api/readings/owner-signing-key/own`, { headers: authed(ownerToken) });
  assert.equal(ownSigning.status, 200);
  assert.equal(((await ownSigning.json()) as typeof envelope).encryptedPrivateKey, envelope.encryptedPrivateKey);

  // No directory published yet.
  assert.equal((await fetch(`${baseUrl}/api/readings/manager-directory`, { headers: authed(ownerToken) })).status, 404);

  // #203 owner-only full-set listing: the owner sees the unadmitted joiner
  // (flagged admitted:false); the main manager gets 403.
  const fullSet = await (await fetch(`${baseUrl}/api/readings/public-key/all`, { headers: authed(ownerToken) })).json() as {
    managers: Array<{ managerIdentityId: string; keyId: string; isOwner: boolean; admitted: boolean }>;
  };
  assert.equal(fullSet.managers.length, 2);
  const ownerEntry = fullSet.managers.find(manager => manager.isOwner)!;
  const secondEntry = fullSet.managers.find(manager => !manager.isOwner)!;
  assert.equal(ownerEntry.admitted, true);
  assert.equal(secondEntry.admitted, false);
  assert.equal((await fetch(`${baseUrl}/api/readings/public-key/all`, { headers: authed(secondToken) })).status, 403);

  const signDirectory = signDirectoryText;
  const putDirectory = (token: string, version: number, directory: string, signature: string) => fetch(
    `${baseUrl}/api/readings/manager-directory`, {
      method: 'PUT', headers: authed(token), body: JSON.stringify({ version, directory, signature }),
    },
  );
  const bothCanonical = (version: number) => canonicalManagerDirectory(version, [ownerEntry, secondEntry]);

  // Only the owner publishes (the main manager still gets 403); bad
  // signatures, wrong-key entries, owner-excluding directories, and
  // duplicate entries are rejected.
  assert.equal((await putDirectory(secondToken, 1, bothCanonical(1), signDirectory(bothCanonical(1)))).status, 403);
  assert.equal((await putDirectory(ownerToken, 1, bothCanonical(1), signDirectory('tampered'))).status, 400);
  const wrongKey = canonicalManagerDirectory(1, [{ managerIdentityId: ownerEntry.managerIdentityId, keyId: 'F'.repeat(64) }]);
  assert.equal((await putDirectory(ownerToken, 1, wrongKey, signDirectory(wrongKey))).status, 400);
  const excludingOwner = canonicalManagerDirectory(1, [secondEntry]);
  const excludingOwnerResponse = await putDirectory(ownerToken, 1, excludingOwner, signDirectory(excludingOwner));
  assert.equal(excludingOwnerResponse.status, 400);
  assert.match(((await excludingOwnerResponse.json()) as { error: string }).error, /must include the publishing owner/);
  const duplicate = canonicalManagerDirectory(1, [ownerEntry, ownerEntry]);
  assert.equal((await putDirectory(ownerToken, 1, duplicate, signDirectory(duplicate))).status, 400);

  // A subset publish is now valid: v1 = {owner} admits nobody new, and the
  // offered set is unchanged (the joiner stays unadmitted).
  const v1 = canonicalManagerDirectory(1, [ownerEntry]);
  assert.equal((await putDirectory(ownerToken, 1, v1, signDirectory(v1))).status, 201);
  // Version must advance monotonically.
  assert.equal((await putDirectory(ownerToken, 1, v1, signDirectory(v1))).status, 409);
  const offeredAfterV1 = await (await fetch(`${baseUrl}/api/readings/public-key`, { headers: authed(ownerToken) })).json() as {
    managers: Array<{ managerIdentityId: string }>;
  };
  assert.deepEqual(offeredAfterV1.managers.map(manager => manager.managerIdentityId), [ownerEntry.managerIdentityId]);

  // Publishing v2 listing the joiner admits them atomically (audited):
  // the offered set flips to exactly the directory contents.
  const admittedEventsBefore = securityEvents.filter(event => event.action === 'manager.admission' && event.outcome === 'admitted').length;
  const v2 = bothCanonical(2);
  assert.equal((await putDirectory(ownerToken, 2, v2, signDirectory(v2))).status, 201);
  const offeredAfterV2 = await (await fetch(`${baseUrl}/api/readings/public-key`, { headers: authed(ownerToken) })).json() as {
    managers: Array<{ managerIdentityId: string }>;
  };
  assert.deepEqual(
    offeredAfterV2.managers.map(manager => manager.managerIdentityId).sort(),
    [ownerEntry.managerIdentityId, secondEntry.managerIdentityId].sort(),
  );
  assert.equal(
    securityEvents.filter(event => event.action === 'manager.admission' && event.outcome === 'admitted').length,
    admittedEventsBefore + 1,
  );

  const directory = await fetch(`${baseUrl}/api/readings/manager-directory`, { headers: authed(secondToken) });
  assert.equal(directory.status, 200);
  const directoryBody = await directory.json() as {
    version: number; directory: string; signature: string; signingKeyId: string; signingPublicKeyPem: string;
  };
  assert.equal(directoryBody.version, 2);
  assert.equal(directoryBody.directory, v2);
  assert.equal(directoryBody.signingKeyId, keyId);
  assert.equal(directoryBody.signingPublicKeyPem, publicKeyPem);
});

test('only the designated owner can initiate a rewrap operation over HTTP', async () => {
  const body = JSON.stringify({
    kind: 'onboarding',
    targetManagerIdentityIds: [ownerIdentityId, secondIdentityId],
    sessionIds: [SESSION_1],
  });
  const rejected = await fetch(`${baseUrl}/api/readings/rewrap/operations`, {
    method: 'POST', headers: authed(secondToken), body,
  });
  assert.equal(rejected.status, 403);
  assert.match(((await rejected.json()) as { error: string }).error, /designated owner/);

  const created = await fetch(`${baseUrl}/api/readings/rewrap/operations`, {
    method: 'POST', headers: authed(ownerToken), body,
  });
  assert.equal(created.status, 201);
  const operation = ((await created.json()) as { operation: { id: string; state: string; missingWraps: number } }).operation;
  assert.equal(operation.state, 'prepared');
  assert.equal(operation.missingWraps, 2);

  // A non-initiator cannot upload wraps to the owner's operation.
  const upload = await fetch(`${baseUrl}/api/readings/rewrap/operations/${operation.id}/wraps`, {
    method: 'PUT', headers: authed(secondToken),
    body: JSON.stringify({ wraps: [{ sessionId: SESSION_1, managerIdentityId: secondIdentityId, keyId: 'A'.repeat(64), wrappedKey: 'W'.repeat(342) }] }),
  });
  assert.equal(upload.status, 403);

  // Commit before verification is rejected.
  const commit = await fetch(`${baseUrl}/api/readings/rewrap/operations/${operation.id}/commit`, {
    method: 'POST', headers: authed(ownerToken),
  });
  assert.equal(commit.status, 409);
});

test('envelope fetches are throttled per account with audit events (issue #74)', async () => {
  const allowedBefore = securityEvents.filter(event => event.action === 'key-envelope.fetch' && event.outcome === 'allowed').length;
  // The owner has not fetched the envelope yet in this suite: 10 fetches pass.
  for (let attempt = 1; attempt <= 10; attempt++) {
    const response = await fetch(`${baseUrl}/api/readings/manager-identity`, { headers: authed(ownerToken) });
    assert.equal(response.status, 200, `fetch ${attempt} should pass`);
    await response.json();
  }
  const throttled = await fetch(`${baseUrl}/api/readings/manager-identity`, { headers: authed(ownerToken) });
  assert.equal(throttled.status, 429);
  const retryAfter = Number(throttled.headers.get('retry-after'));
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After should be within the window, got ${retryAfter}`);
  assert.match(((await throttled.json()) as { error: string }).error, /Too many key-envelope fetches/);
  const fetchEvents = securityEvents.filter(event => event.action === 'key-envelope.fetch');
  assert.equal(fetchEvents.filter(event => event.outcome === 'allowed').length, allowedBefore + 10);
  assert.equal(fetchEvents.filter(event => event.outcome === 'throttled').length, 1);
});

test('recovery rotation replaces both envelopes atomically over HTTP (issue #74)', async () => {
  const rotationBody = JSON.stringify({
    passphraseEnvelope: {
      encryptedPrivateKey: 'D'.repeat(1600), salt: 'D'.repeat(22), iv: 'D'.repeat(16), kdfIterations: 600_000,
    },
    recoveryEnvelope: {
      encryptedPrivateKey: 'E'.repeat(1600), salt: 'E'.repeat(22), iv: 'E'.repeat(16), kdfIterations: 600_000,
    },
  });
  const rotated = await fetch(`${baseUrl}/api/readings/manager-identity/recovery-rotation`, {
    method: 'PUT', headers: authed(secondToken), body: rotationBody,
  });
  assert.equal(rotated.status, 200);
  assert.deepEqual(await rotated.json(), { saved: true, rotated: true });

  // The caller's record now holds only the rotated envelopes (old recovery
  // envelope gone, so the used recovery key no longer decrypts anything).
  const own = await fetch(`${baseUrl}/api/readings/manager-identity`, { headers: authed(secondToken) });
  assert.equal(own.status, 200);
  const identity = ((await own.json()) as {
    identity: { managerIdentityId: string; encryptedPrivateKey: string; recoveryEncryptedPrivateKey: string };
  }).identity;
  assert.equal(identity.managerIdentityId, secondIdentityId);
  assert.equal(identity.encryptedPrivateKey, 'D'.repeat(1600));
  assert.equal(identity.recoveryEncryptedPrivateKey, 'E'.repeat(1600));
  assert.ok(securityEvents.some(event => event.action === 'recovery.key-rotated' && event.outcome === 'rotated'));

  // Malformed replacement envelopes are rejected.
  const invalid = await fetch(`${baseUrl}/api/readings/manager-identity/recovery-rotation`, {
    method: 'PUT', headers: authed(secondToken),
    body: JSON.stringify({ passphraseEnvelope: { encryptedPrivateKey: 'short' }, recoveryEnvelope: {} }),
  });
  assert.equal(invalid.status, 400);
});

test('a new joiner does not change the offered set until publish admits them, and onboarding prepare is gated (#203)', async () => {
  const thirdToken = await login('third@example.test', 'third-password');
  const offeredIds = async (token: string) => {
    const response = await fetch(`${baseUrl}/api/readings/public-key`, { headers: authed(token) });
    assert.equal(response.status, 200);
    return ((await response.json()) as { managers: Array<{ managerIdentityId: string }> }).managers
      .map(manager => manager.managerIdentityId).sort();
  };

  // The offered set after directory v2 is {owner, second}.
  const beforeJoiner = await offeredIds(thirdToken);
  assert.deepEqual(beforeJoiner, [ownerIdentityId, secondIdentityId].sort());

  // The joiner creates their identity: it exists and unlocks normally, but
  // the recorder-visible set does not change (recorders keep recording).
  const thirdBody = makeIdentityBody('G');
  const thirdCreated = await fetch(`${baseUrl}/api/readings/manager-identity`, {
    method: 'PUT', headers: authed(thirdToken), body: JSON.stringify(thirdBody),
  });
  assert.equal(thirdCreated.status, 201);
  const thirdJson = await thirdCreated.json() as { identity: { managerIdentityId: string; keyId: string; admitted: boolean } };
  const thirdIdentityId = thirdJson.identity.managerIdentityId;
  assert.equal(thirdJson.identity.admitted, false);
  assert.deepEqual(await offeredIds(thirdToken), beforeJoiner);

  // The owner full set shows the joiner unadmitted; non-owners cannot read it.
  const fullSetResponse = await fetch(`${baseUrl}/api/readings/public-key/all`, { headers: authed(ownerToken) });
  assert.equal(fullSetResponse.status, 200);
  const fullSet = await fullSetResponse.json() as {
    managers: Array<{ managerIdentityId: string; keyId: string; isOwner: boolean; admitted: boolean }>;
  };
  assert.equal(fullSet.managers.find(manager => manager.managerIdentityId === thirdIdentityId)?.admitted, false);
  assert.equal((await fetch(`${baseUrl}/api/readings/public-key/all`, { headers: authed(thirdToken) })).status, 403);

  // Publish-before-rewrap gate: onboarding targeting the unadmitted joiner
  // is rejected with 409 directing the owner to publish first.
  const gatedBody = JSON.stringify({
    kind: 'onboarding',
    targetManagerIdentityIds: [ownerIdentityId, secondIdentityId, thirdIdentityId],
    sessionIds: [SESSION_1],
  });
  const gated = await fetch(`${baseUrl}/api/readings/rewrap/operations`, {
    method: 'POST', headers: authed(ownerToken), body: gatedBody,
  });
  assert.equal(gated.status, 409);
  assert.match(((await gated.json()) as { error: string }).error, /not admitted yet.*Publish a signed manager directory/s);

  // Publishing v3 listing the joiner admits them atomically (audited) and
  // the offered set flips to exactly the directory contents.
  const admissionEventsBefore = securityEvents.filter(event => event.action === 'manager.admission').length;
  const v3 = canonicalManagerDirectory(3, fullSet.managers);
  const published = await fetch(`${baseUrl}/api/readings/manager-directory`, {
    method: 'PUT', headers: authed(ownerToken),
    body: JSON.stringify({ version: 3, directory: v3, signature: signDirectoryText(v3) }),
  });
  assert.equal(published.status, 201);
  assert.equal(
    securityEvents.filter(event => event.action === 'manager.admission').length,
    admissionEventsBefore + 1,
  );
  assert.deepEqual(await offeredIds(thirdToken), [ownerIdentityId, secondIdentityId, thirdIdentityId].sort());

  // Now the onboarding rewrap prepares.
  const prepared = await fetch(`${baseUrl}/api/readings/rewrap/operations`, {
    method: 'POST', headers: authed(ownerToken), body: gatedBody,
  });
  assert.equal(prepared.status, 201);
});
