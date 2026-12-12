import assert from 'node:assert/strict';
import { test } from 'node:test';
import { provisionManager, revokeManager } from './manager-provisioning.js';

function fakeDatabase() {
  const assignments = new Map<string, { email: string; role: string; active: boolean }>();
  return {
    assignments,
    async query(sql: string, values: unknown[] = []) {
      const uid = String(values[0]);
      if (sql.startsWith('INSERT')) {
        assignments.set(uid, { email: String(values[1]), role: 'manager', active: true });
        return { rows: [], rowCount: 1 };
      }
      const current = assignments.get(uid);
      if (current?.role === 'manager' && current.active) {
        current.active = false;
        return { rows: [{ email: current.email }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test('provider provisioning verifies Firebase identity and supports multiple equal managers', async () => {
  const database = fakeDatabase();
  const identities = new Map([
    ['manager-1', { uid: 'manager-1', email: 'one@example.test', disabled: false }],
    ['manager-2', { uid: 'manager-2', email: 'two@example.test', disabled: false }],
  ]);
  const auth = { async getUser(uid: string) {
    const identity = identities.get(uid as 'manager-1' | 'manager-2');
    if (!identity) throw new Error('Firebase user not found');
    return identity;
  } };
  await provisionManager(auth, database, 'manager-1');
  await provisionManager(auth, database, 'manager-2');
  assert.equal(database.assignments.size, 2);
  assert.equal(database.assignments.get('manager-1')?.role, 'manager');
  assert.equal(database.assignments.get('manager-2')?.role, 'manager');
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

test('provider revocation deactivates only manager assignments and rejects missing assignments', async () => {
  const database = fakeDatabase();
  await provisionManager({ async getUser(uid) { return { uid, email: 'manager@example.test' }; } }, database, 'manager-1');
  assert.deepEqual(await revokeManager(database, 'manager-1'), { uid: 'manager-1', email: 'manager@example.test' });
  assert.equal(database.assignments.get('manager-1')?.active, false);
  await assert.rejects(revokeManager(database, 'manager-1'), /No active manager assignment/);
});
