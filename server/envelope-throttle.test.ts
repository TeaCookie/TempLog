import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  ENVELOPE_FETCH_ACTION,
  ENVELOPE_FETCH_LIMIT,
  ENVELOPE_FETCH_WINDOW_MS,
  authorizeEnvelopeFetch,
  createManagerIdentity,
  getCurrentIdentityForUser,
  updateEnvelopesAfterRecovery,
  updateRecoveryEnvelope,
  type KeyEnvelope,
} from './manager-identities.js';

type EventRow = { actor_uid: string; action: string; outcome: string; event_class?: string; created_at: Date };
type IdentityRow = Record<string, unknown>;

function fakeStore() {
  const events: EventRow[] = [];
  const identities: IdentityRow[] = [];
  let clock = new Date('2026-01-01T00:00:00.000Z');

  async function handle(sql: string, values: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> {
    if (sql.includes('INSERT INTO security_events')) {
      const [actor_uid, , action, outcome, , eventClass] = values as string[];
      events.push({ actor_uid, action, outcome, event_class: eventClass, created_at: clock });
      return { rows: [{ id: 'evt' }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)') && sql.includes('FROM security_events')) {
      const [actorUid, action, windowStart] = values as string[];
      const startMs = new Date(windowStart).getTime();
      const inWindow = events.filter(event =>
        event.actor_uid === actorUid && event.action === action &&
        event.outcome === 'allowed' && event.created_at.getTime() >= startMs);
      const oldest = inWindow.length
        ? new Date(Math.min(...inWindow.map(event => event.created_at.getTime())))
        : null;
      return { rows: [{ count: inWindow.length, oldest }], rowCount: 1 };
    }
    if (sql.includes('SELECT is_owner FROM app_users')) {
      return { rows: [{ is_owner: values[0] === 'owner-uid' }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO manager_identities')) {
      const [id, firebase_uid, public_key_pem, key_id, is_owner, encrypted, salt, iv, kdf, rEnc, rSalt, rIv, rKdf] = values;
      const row: IdentityRow = {
        id, firebase_uid, public_key_pem, key_id, is_owner, status: 'current',
        encrypted_private_key: encrypted, salt, iv, kdf_iterations: kdf,
        recovery_encrypted_private_key: rEnc, recovery_salt: rSalt, recovery_iv: rIv, recovery_kdf_iterations: rKdf,
        created_at: clock, retired_at: null,
      };
      identities.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('FROM manager_identities WHERE firebase_uid')) {
      const current = identities.filter(row => row.firebase_uid === values[0] && row.status === 'current');
      const row = current[current.length - 1];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('recovery_encrypted_private_key = $5')) {
      const row = identities.find(item => item.firebase_uid === values[8] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.encrypted_private_key, row.salt, row.iv, row.kdf_iterations,
        row.recovery_encrypted_private_key, row.recovery_salt, row.recovery_iv, row.recovery_kdf_iterations] = values.slice(0, 8);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.includes('SET recovery_encrypted_private_key = $1')) {
      const row = identities.find(item => item.firebase_uid === values[4] && item.status === 'current');
      if (!row) return { rows: [], rowCount: 0 };
      [row.recovery_encrypted_private_key, row.recovery_salt, row.recovery_iv, row.recovery_kdf_iterations] = values.slice(0, 4);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    // Issue #144: identity creation advances any pending key reset; none exists here.
    if (sql.includes('manager_key_resets')) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected fake query: ${sql}`);
  }

  return {
    database: { query: handle },
    events, identities,
    setClock(value: Date) { clock = value; },
    now: () => clock,
  };
}

const envelope = (character: string): KeyEnvelope => ({
  encryptedPrivateKey: character.repeat(1600),
  salt: character.repeat(22),
  iv: character.repeat(16),
  kdfIterations: 600_000,
});

test('envelope fetches are throttled per account and audited as routine events', async () => {
  assert.equal(ENVELOPE_FETCH_LIMIT, 10);
  assert.equal(ENVELOPE_FETCH_WINDOW_MS, 60_000);
  assert.equal(ENVELOPE_FETCH_ACTION, 'key-envelope.fetch');
  const store = fakeStore();
  const t0 = new Date('2026-01-01T00:00:00.000Z');

  for (let attempt = 1; attempt <= 3; attempt++) {
    const decision = await authorizeEnvelopeFetch(store.database, 'owner-uid', { now: t0, limit: 3 });
    assert.deepEqual(decision, { allowed: true });
  }
  const throttled = await authorizeEnvelopeFetch(store.database, 'owner-uid', { now: t0, limit: 3 });
  assert.equal(throttled.allowed, false);
  if (!throttled.allowed) {
    assert.ok(throttled.retryAfterSeconds >= 1 && throttled.retryAfterSeconds <= 60);
  }
  // Another account is unaffected, and every decision was audited.
  assert.deepEqual(
    await authorizeEnvelopeFetch(store.database, 'second-uid', { now: t0, limit: 3 }),
    { allowed: true },
  );
  assert.equal(store.events.filter(event => event.outcome === 'allowed').length, 4);
  assert.equal(store.events.filter(event => event.outcome === 'throttled').length, 1);
  assert.ok(store.events.every(event => event.action === ENVELOPE_FETCH_ACTION));
  // Envelope-fetch audits are routine events (90-day retention, issue #74):
  // the writer must populate event_class so purgeRoutineSecurityEvents and
  // GET /security-events classify them instead of leaving NULL.
  assert.ok(store.events.every(event => event.event_class === 'routine'));

  // Once the oldest allowed fetch leaves the window, fetches pass again.
  const later = new Date(t0.getTime() + ENVELOPE_FETCH_WINDOW_MS + 1000);
  store.setClock(later);
  assert.deepEqual(
    await authorizeEnvelopeFetch(store.database, 'owner-uid', { now: later, limit: 3 }),
    { allowed: true },
  );
});

test('recovery rotation replaces both envelopes on the same identity and audits the rotation', async () => {
  const store = fakeStore();
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const identity = await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: publicKey,
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('B'),
  });

  // Invalid replacement envelopes are rejected without touching the record.
  await assert.rejects(
    updateEnvelopesAfterRecovery(store.database, 'owner-uid', {
      passphraseEnvelope: envelope('C'),
      recoveryEnvelope: { encryptedPrivateKey: 'short', salt: 'x', iv: 'y', kdfIterations: 1 },
    }),
    /Valid passphrase and replacement recovery envelopes/,
  );
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.recoveryEnvelope?.encryptedPrivateKey, 'B'.repeat(1600));

  await updateEnvelopesAfterRecovery(store.database, 'owner-uid', {
    passphraseEnvelope: envelope('C'),
    recoveryEnvelope: envelope('D'),
  });
  const rotated = await getCurrentIdentityForUser(store.database, 'owner-uid');
  assert.equal(rotated?.managerIdentityId, identity.managerIdentityId, 'same identity restored, not a new one');
  assert.equal(rotated?.publicKeyPem, publicKey);
  assert.equal(rotated?.passphraseEnvelope.encryptedPrivateKey, 'C'.repeat(1600));
  assert.equal(rotated?.recoveryEnvelope?.encryptedPrivateKey, 'D'.repeat(1600), 'previous recovery envelope replaced');
  assert.ok(store.events.some(event => event.action === 'recovery.key-rotated' && event.outcome === 'rotated'));
  // Recovery rotation is a significant event (kept indefinitely, not purged
  // with routine rows), so its event_class must be significant, not NULL.
  assert.ok(store.events.filter(event => event.action === 'recovery.key-rotated').every(event => event.event_class === 'significant'));

  await assert.rejects(
    updateEnvelopesAfterRecovery(store.database, 'missing-uid', {
      passphraseEnvelope: envelope('E'),
      recoveryEnvelope: envelope('F'),
    }),
    /no current cryptographic identity/,
  );
});

test('manual recovery replacement audits as a rotation and rejects unknown managers', async () => {
  const store = fakeStore();
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  await createManagerIdentity(store.database, 'owner-uid', {
    publicKeyPem: publicKey,
    passphraseEnvelope: envelope('A'),
    recoveryEnvelope: envelope('B'),
  });
  await updateRecoveryEnvelope(store.database, 'owner-uid', envelope('G'));
  assert.equal((await getCurrentIdentityForUser(store.database, 'owner-uid'))?.recoveryEnvelope?.encryptedPrivateKey, 'G'.repeat(1600));
  assert.ok(store.events.some(event => event.action === 'recovery.key-rotated' && event.outcome === 'replaced'));
  await assert.rejects(updateRecoveryEnvelope(store.database, 'missing-uid', envelope('H')), /no current cryptographic identity/);
});
