import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRIMARY_ENROLLMENT_HOLD_MS, authTimeFromIdToken, decideMeFailure, enrollmentCompletionAction, enrollmentRouteForRole, shouldHoldForPrimaryEnrollment } from './auth-session.js';

test('enrollment routing is role-aware: recorders never land in the manager form (#134)', () => {
  assert.equal(enrollmentRouteForRole('recorder'), 'recorder');
  assert.equal(enrollmentRouteForRole('manager'), 'manager');
  assert.equal(enrollmentRouteForRole('unknown'), 'choice');
  assert.equal(enrollmentRouteForRole(undefined), 'choice');
  assert.equal(enrollmentRouteForRole(null), 'choice');
});

test('a post-MFA 401 retries before it may sign out; 403 signs out at once; other failures stay transient (#135)', () => {
  // The stamp-race window: first 401 after SMS verification must retry.
  assert.equal(decideMeFailure(401, 0), 'retry');
  assert.equal(decideMeFailure(401, 1), 'retry');
  // Only the exhausted sequence is definitive on a 401.
  assert.equal(decideMeFailure(401, 2), 'sign-out');
  assert.equal(decideMeFailure(401, 5), 'sign-out');
  // No active role (disabled/unprovisioned): unauthenticated, sign out now.
  assert.equal(decideMeFailure(403, 0), 'sign-out');
  assert.equal(decideMeFailure(403, 5), 'sign-out');
  // Storage/network trouble must never bounce a just-verified session.
  assert.equal(decideMeFailure(503, 0), 'transient');
  assert.equal(decideMeFailure(500, 9), 'transient');
  assert.equal(decideMeFailure(null, 0), 'transient');
});

test('post-enrollment /me rejection routes only a 401 to the daily-SMS fallback (#139)', () => {
  assert.equal(enrollmentCompletionAction(401), 'daily-fallback');
  assert.equal(enrollmentCompletionAction(403), 'failed');
  assert.equal(enrollmentCompletionAction(500), 'failed');
  assert.equal(enrollmentCompletionAction(503), 'failed');
});

test('cross-tab hold: own pending flag always holds; a fresh foreign flag holds; a stale flag does not (#149)', () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldHoldForPrimaryEnrollment(true, null, now), true);
  assert.equal(shouldHoldForPrimaryEnrollment(false, null, now), false);
  assert.equal(shouldHoldForPrimaryEnrollment(false, now, now), true);
  assert.equal(shouldHoldForPrimaryEnrollment(false, now - PRIMARY_ENROLLMENT_HOLD_MS + 1, now), true);
  assert.equal(shouldHoldForPrimaryEnrollment(false, now - PRIMARY_ENROLLMENT_HOLD_MS, now), false);
  assert.equal(shouldHoldForPrimaryEnrollment(false, now + 1000, now), false);
});

test('auth_time is read from the token payload for login-event dedupe (#135)', () => {
  const payload = btoa(JSON.stringify({ auth_time: 1750000000 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(authTimeFromIdToken(`header.${payload}.signature`), 1750000000);
  assert.equal(authTimeFromIdToken('not-a-jwt'), undefined);
  assert.equal(authTimeFromIdToken(`header.${btoa('{}')}.signature`), undefined);
});
