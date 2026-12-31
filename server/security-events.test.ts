import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ROUTINE_SECURITY_ACTIONS,
  SIGNIFICANT_SECURITY_ACTIONS,
  listSecurityEvents,
  purgeRoutineSecurityEvents,
  recordSecurityEvent,
  securityEventClass,
} from './security-events.js';

type Row = Record<string, unknown>;

function fakeDatabase(initial: Row[] = []) {
  const events: Row[] = [...initial];
  let seq = events.length;
  return {
    events,
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO security_events')) {
        const [actorUid, actorEmail, targetUid, targetId, action, outcome, eventClass] = values as string[];
        const row: Row = {
          id: String(++seq), actor_uid: actorUid, actor_email: actorEmail,
          target_uid: targetUid, target_id: targetId, action, outcome,
          event_class: eventClass, created_at: new Date(),
        };
        events.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('DELETE FROM security_events')) {
        const cutoff = Date.parse(String(values[0]));
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          const row = events[i];
          // Mirror the real SQL: NULL-class rows with a known routine
          // action (legacy #74 throttle rows) count as routine.
          const isRoutine = row.event_class === 'routine' ||
            (row.event_class == null && (ROUTINE_SECURITY_ACTIONS as readonly string[]).includes(String(row.action)));
          if (isRoutine && Date.parse(String(row.created_at)) < cutoff) {
            events.splice(i, 1);
            removed++;
          }
        }
        return { rows: [], rowCount: removed };
      }
      if (sql.includes('FROM security_events')) {
        return { rows: [...events].reverse(), rowCount: events.length };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
  };
}

test('security taxonomy classifies routine actions for 90-day retention', () => {
  for (const action of ROUTINE_SECURITY_ACTIONS) assert.equal(securityEventClass(action), 'routine', action);
  assert.ok(ROUTINE_SECURITY_ACTIONS.includes('login.success'));
  assert.ok(ROUTINE_SECURITY_ACTIONS.includes('envelope.fetch'));
  assert.ok(ROUTINE_SECURITY_ACTIONS.includes('key-envelope.fetch'));
  assert.equal(securityEventClass('key-envelope.fetch'), 'routine');
  assert.ok(ROUTINE_SECURITY_ACTIONS.includes('device.registered'));
});

test('security taxonomy classifies significant actions as retained indefinitely', () => {
  for (const action of SIGNIFICANT_SECURITY_ACTIONS) assert.equal(securityEventClass(action), 'significant', action);
  assert.equal(securityEventClass('recovery.key-rotated'), 'significant');
  assert.equal(securityEventClass('owner.bootstrapped'), 'significant');
  assert.equal(securityEventClass('owner.recovery-agreement'), 'significant');
  for (const action of ['manager.onboarded', 'manager.removed', 'manager.admission', 'compromise.reported', 'owner.recovery', 'owner.recovery-agreement', 'owner.bootstrapped', 'rewrap.started', 'rewrap.committed', 'key.rotation', 'recovery.key-rotated', 'device.revoked', 'company.deleted']) {
    assert.ok(SIGNIFICANT_SECURITY_ACTIONS.includes(action as never), action);
  }
  assert.throws(() => securityEventClass('login.whatever'), /Unknown security event action/);
});

test('security events store actor, target, action, outcome and timestamp only — never secrets', async () => {
  const database = fakeDatabase();
  const secret = 'do-not-store-this-secret';
  await recordSecurityEvent(database, {
    actorUid: 'manager-1', actorEmail: 'manager@example.test',
    targetUid: 'manager-1', targetId: 'device-row-1',
    action: 'device.registered', outcome: 'success',
    // Cast: hostile/accidental extra fields must be dropped by the helper.
    passphrase: secret, privateKey: secret, plaintext: 'reading-42',
  } as never);
  assert.equal(database.events.length, 1);
  const row = database.events[0];
  assert.deepEqual(Object.keys(row).sort(), [
    'action', 'actor_email', 'actor_uid', 'created_at', 'event_class', 'id', 'outcome', 'target_id', 'target_uid',
  ]);
  assert.equal(JSON.stringify(row).includes(secret), false);
  assert.equal(JSON.stringify(row).includes('reading-42'), false);

  const listed = await listSecurityEvents(database);
  assert.equal(listed[0].action, 'device.registered');
  assert.equal(listed[0].eventClass, 'routine');
  assert.equal(listed[0].actorUid, 'manager-1');
});

test('routine events purge after 90 days while significant events are kept indefinitely', async () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const dayMs = 24 * 60 * 60 * 1000;
  const database = fakeDatabase([
    { id: '1', action: 'login.success', outcome: 'success', event_class: 'routine', actor_uid: 'm', actor_email: null, target_uid: null, target_id: null, created_at: new Date(now.getTime() - 91 * dayMs).toISOString() },
    { id: '2', action: 'login.success', outcome: 'success', event_class: 'routine', actor_uid: 'm', actor_email: null, target_uid: null, target_id: null, created_at: new Date(now.getTime() - 89 * dayMs).toISOString() },
    { id: '3', action: 'manager.removed', outcome: 'success', event_class: 'significant', actor_uid: 'm', actor_email: null, target_uid: 'x', target_id: null, created_at: new Date(now.getTime() - 365 * dayMs).toISOString() },
    { id: '4', action: 'device.revoked', outcome: 'success', event_class: 'significant', actor_uid: 'm', actor_email: null, target_uid: 'x', target_id: 'r', created_at: new Date(now.getTime() - 900 * dayMs).toISOString() },
    // Legacy rows from the #74 throttle writer before event_class existed.
    { id: '5', action: 'key-envelope.fetch', outcome: 'allowed', event_class: null, actor_uid: 'm', actor_email: null, target_uid: null, target_id: null, created_at: new Date(now.getTime() - 100 * dayMs).toISOString() },
    { id: '6', action: 'recovery.key-rotated', outcome: 'rotated', event_class: null, actor_uid: 'm', actor_email: null, target_uid: 'x', target_id: null, created_at: new Date(now.getTime() - 400 * dayMs).toISOString() },
  ]);
  assert.equal(await purgeRoutineSecurityEvents(database, now), 2);
  const remaining = await listSecurityEvents(database);
  const actions = remaining.map((event) => event.action).sort();
  assert.deepEqual(actions, ['device.revoked', 'login.success', 'manager.removed', 'recovery.key-rotated']);
  // Legacy NULL-class rows surface with their taxonomy class, never null.
  assert.equal(remaining.find((event) => event.action === 'recovery.key-rotated')?.eventClass, 'significant');
  // Second purge is a no-op.
  assert.equal(await purgeRoutineSecurityEvents(database, now), 0);
});
