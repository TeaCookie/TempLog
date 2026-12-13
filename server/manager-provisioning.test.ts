import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MASTER_RECOVERY_DISCLOSURE, MASTER_RECOVERY_DISCLOSURE_VERSION, provisionManager, revokeManager } from './manager-provisioning.js';

function fakeDatabase() {
  const assignments = new Map<string, { email: string; role: string; active: boolean; isOwner: boolean; masterRecoveryAgreedAt: string | null; masterRecoveryDisclosureVersion: string | null }>();
  return {
    assignments,
    async query(sql: string, values: unknown[] = []) {
      if (sql.startsWith('UPDATE') && sql.includes('master_recovery_agreed_at')) {
        const uid = String(values[0]);
        const current = assignments.get(uid);
        if (current) {
          current.masterRecoveryAgreedAt ??= new Date().toISOString();
          current.masterRecoveryDisclosureVersion = String(values[1]);
        }
        return { rows: [], rowCount: current ? 1 : 0 };
      }
      if (sql.includes("is_owner = TRUE AND active = TRUE AND firebase_uid <>")) {
        const excluded = String(values[0]);
        const rows = [...assignments.entries()]
          .filter(([uid, row]) => uid !== excluded && row.isOwner && row.active)
          .map(([firebase_uid]) => ({ email: '', firebase_uid }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith('INSERT')) {
        const uid = String(values[0]);
        const current = assignments.get(uid);
        assignments.set(uid, {
          email: String(values[1]),
          role: 'manager',
          active: true,
          isOwner: (current?.isOwner ?? false) || values[2] === true,
          masterRecoveryAgreedAt: current?.masterRecoveryAgreedAt ?? null,
          masterRecoveryDisclosureVersion: current?.masterRecoveryDisclosureVersion ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      const uid = String(values[0]);
      const current = assignments.get(uid);
      if (sql.startsWith('UPDATE') && current?.role === 'manager' && current.active) {
        current.active = false;
        return { rows: [{ email: current.email }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function fakeAuth(identities: Map<string, { uid: string; email?: string; disabled?: boolean }>) {
  return { async getUser(uid: string) {
    const identity = identities.get(uid);
    if (!identity) throw new Error('Firebase user not found');
    return identity;
  } };
}

test('provider provisioning verifies Firebase identity and supports multiple equal managers', async () => {
  const database = fakeDatabase();
  const auth = fakeAuth(new Map([
    ['manager-1', { uid: 'manager-1', email: 'one@example.test', disabled: false }],
    ['manager-2', { uid: 'manager-2', email: 'two@example.test', disabled: false }],
  ]));
  await provisionManager(auth, database, 'manager-1');
  await provisionManager(auth, database, 'manager-2');
  assert.equal(database.assignments.size, 2);
  assert.equal(database.assignments.get('manager-1')?.role, 'manager');
  assert.equal(database.assignments.get('manager-2')?.role, 'manager');
  assert.equal(database.assignments.get('manager-1')?.isOwner, false);
});

test('exactly one designated owner can be flagged at provisioning', async () => {
  const database = fakeDatabase();
  const auth = fakeAuth(new Map([
    ['owner-1', { uid: 'owner-1', email: 'owner@example.test' }],
    ['manager-2', { uid: 'manager-2', email: 'two@example.test' }],
  ]));
  const owner = await provisionManager(auth, database, 'owner-1', { isOwner: true });
  assert.equal(owner.isOwner, true);
  assert.equal(database.assignments.get('owner-1')?.isOwner, true);
  // Re-provisioning the same owner keeps the flag.
  await provisionManager(auth, database, 'owner-1', { isOwner: true });
  assert.equal(database.assignments.get('owner-1')?.isOwner, true);
  // Re-provisioning without the flag never clears it.
  await provisionManager(auth, database, 'owner-1');
  assert.equal(database.assignments.get('owner-1')?.isOwner, true);
  // A second owner is rejected.
  await assert.rejects(
    provisionManager(auth, database, 'manager-2', { isOwner: true }),
    /designated company owner is already flagged/,
  );
  assert.equal(database.assignments.get('manager-2'), undefined);
  // Plain manager provisioning still works alongside the owner.
  await provisionManager(auth, database, 'manager-2');
  assert.equal(database.assignments.get('manager-2')?.isOwner, false);
});

test('provider provisioning rejects disabled or email-less Firebase identities', async () => {
  const database = fakeDatabase();
  await assert.rejects(provisionManager({ async getUser(uid) { return { uid, email: 'disabled@example.test', disabled: true }; } }, database, 'disabled'));
  await assert.rejects(provisionManager({ async getUser(uid) { return { uid, disabled: false }; } }, database, 'missing-email'));
  assert.equal(database.assignments.size, 0);
});

test('provisioning and revocation record significant manager security events when a recorder is supplied', async () => {
  const database = fakeDatabase();
  const recorded: Array<{ action: string; targetUid: string; outcome: string }> = [];
  const recordEvent = async (event: { action: string; targetUid: string; outcome: string }) => { recorded.push(event); };
  await provisionManager({ async getUser(uid) { return { uid, email: 'manager@example.test' }; } }, database, 'manager-1', recordEvent);
  await revokeManager(database, 'manager-1', recordEvent);
  assert.deepEqual(recorded, [
    { actorUid: null, actorEmail: null, action: 'manager.onboarded', targetUid: 'manager-1', outcome: 'success' },
    { actorUid: null, actorEmail: null, action: 'manager.removed', targetUid: 'manager-1', outcome: 'success' },
  ]);
});

test('owner provisioning records the advance master-recovery agreement and disclosure', async () => {
  const database = fakeDatabase();
  const auth = fakeAuth(new Map([
    ['owner-1', { uid: 'owner-1', email: 'owner@example.test' }],
    ['manager-2', { uid: 'manager-2', email: 'two@example.test' }],
  ]));
  // The disclosure accurately states the operator's technical capability.
  assert.match(MASTER_RECOVERY_DISCLOSURE, /technically gives the operator the capability to access historical company data/);
  assert.match(MASTER_RECOVERY_DISCLOSURE, /never in the database or server configuration/);
  assert.match(MASTER_RECOVERY_DISCLOSURE, /not used for routine manager recovery/);

  const owner = await provisionManager(auth, database, 'owner-1', { isOwner: true, masterRecoveryAcknowledged: true });
  assert.equal(owner.masterRecoveryDisclosureVersion, MASTER_RECOVERY_DISCLOSURE_VERSION);
  const recorded = database.assignments.get('owner-1');
  assert.ok(recorded?.masterRecoveryAgreedAt);
  assert.equal(recorded?.masterRecoveryDisclosureVersion, MASTER_RECOVERY_DISCLOSURE_VERSION);

  // Re-provisioning without acknowledgement never clears the recorded agreement.
  await provisionManager(auth, database, 'owner-1');
  assert.equal(database.assignments.get('owner-1')?.masterRecoveryDisclosureVersion, MASTER_RECOVERY_DISCLOSURE_VERSION);
  assert.ok(database.assignments.get('owner-1')?.masterRecoveryAgreedAt);

  // A plain manager has no agreement recorded.
  const manager = await provisionManager(auth, database, 'manager-2');
  assert.equal(manager.masterRecoveryDisclosureVersion, null);
  assert.equal(database.assignments.get('manager-2')?.masterRecoveryAgreedAt, null);

  // Acknowledgement for a non-owner is rejected rather than silently dropped.
  await assert.rejects(
    provisionManager(auth, database, 'manager-2', { masterRecoveryAcknowledged: true }),
    /only be recorded for the designated owner/,
  );
});

test('provider revocation deactivates only manager assignments and rejects missing assignments', async () => {
  const database = fakeDatabase();
  const auth = fakeAuth(new Map([['manager-1', { uid: 'manager-1', email: 'manager@example.test' }]]));
  await provisionManager(auth, database, 'manager-1');
  assert.deepEqual(await revokeManager(database, 'manager-1'), { uid: 'manager-1', email: 'manager@example.test' });
  assert.equal(database.assignments.get('manager-1')?.active, false);
  await assert.rejects(revokeManager(database, 'manager-1'), /No active manager assignment/);
});
