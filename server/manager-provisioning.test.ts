import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOwnerProvisionFlag, provisionManager, revokeManager } from './manager-provisioning.js';

function fakeDatabase() {
  const assignments = new Map<string, { email: string; role: string; active: boolean; isOwner: boolean }>();
  return {
    assignments,
    async query(sql: string, values: unknown[] = []) {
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

test('owner provision flag accepts --owner and the bare owner word that survives PowerShell npm', () => {
  assert.equal(isOwnerProvisionFlag('--owner'), true);
  assert.equal(isOwnerProvisionFlag('owner'), true);
  assert.equal(isOwnerProvisionFlag(undefined), false);
  assert.equal(isOwnerProvisionFlag(''), false);
  assert.equal(isOwnerProvisionFlag('--bogus'), false);
});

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

test('owner provisioning also records the significant owner.bootstrapped event', async () => {
  const database = fakeDatabase();
  const recorded: Array<{ action: string; targetUid: string; outcome: string }> = [];
  const recordEvent = async (event: { action: string; targetUid: string; outcome: string }) => { recorded.push(event); };
  await provisionManager(
    { async getUser(uid) { return { uid, email: 'owner@example.test' }; } },
    database, 'owner-1', { isOwner: true }, recordEvent,
  );
  assert.deepEqual(recorded, [
    { actorUid: null, actorEmail: null, action: 'manager.onboarded', targetUid: 'owner-1', outcome: 'success' },
    { actorUid: null, actorEmail: null, action: 'owner.bootstrapped', targetUid: 'owner-1', outcome: 'success' },
  ]);

  // Plain manager provisioning does not emit the bootstrap event.
  recorded.length = 0;
  await provisionManager(
    { async getUser(uid) { return { uid, email: 'manager@example.test' }; } },
    database, 'manager-9', recordEvent,
  );
  assert.deepEqual(recorded.map(event => event.action), ['manager.onboarded']);
});

test('provider revocation deactivates only manager assignments and rejects missing assignments', async () => {
  const database = fakeDatabase();
  const auth = fakeAuth(new Map([['manager-1', { uid: 'manager-1', email: 'manager@example.test' }]]));
  await provisionManager(auth, database, 'manager-1');
  assert.deepEqual(await revokeManager(database, 'manager-1'), { uid: 'manager-1', email: 'manager@example.test' });
  assert.equal(database.assignments.get('manager-1')?.active, false);
  await assert.rejects(revokeManager(database, 'manager-1'), /No active manager assignment/);
});
