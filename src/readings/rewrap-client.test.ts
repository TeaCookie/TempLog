import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptSession, encryptSession, getManagerKeyId, type EncryptedSession } from './session-crypto.js';
import {
  applyRevertScope,
  fetchBulkRevertCandidates,
  fetchRevertAudit,
  runBulkRevert,
  runRevertUndo,
  runSessionRevert,
  isWrappedForAllManagers,
  runRewrapOperation,
  sessionWrapManagerIds,
  verifyOwnRewrapWraps,
  verifyPendingRewrapOperations,
  type ManagerReplacementAck,
  type RevertScope,
  type RevertUndoAck,
  type RewrapApi,
  type RewrapOperationSummary,
  type RetainedSessionRecord,
} from './rewrap-client.js';
import type { SessionPayload } from './voiding.js';

function pem(bytes: ArrayBuffer, label: string): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  const encoded = btoa(binary).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----`;
}

async function makeManager(managerIdentityId: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const publicKeyPem = pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY');
  return {
    managerIdentityId,
    publicKeyPem,
    privateKeyPem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
    keyId: await getManagerKeyId(publicKeyPem),
  };
}

type Staged = { sessionId: string; managerIdentityId: string; keyId: string; wrappedKey: string };

/** In-memory stand-in for the server rewrap endpoints, mirroring their state rules. */
class FakeRewrapApi implements RewrapApi {
  operation: RewrapOperationSummary | null = null;
  staged: Staged[] = [];
  verifications = new Set<string>();
  wrapUploads = 0;
  sessions = new Map<string, EncryptedSession>();

  constructor(retained: RetainedSessionRecord[]) {
    for (const record of retained) this.sessions.set(record.id, record.envelope);
  }

  summary(): RewrapOperationSummary {
    const operation = this.operation!;
    const total = operation.sessionIds.length * operation.targetManagerIdentityIds.length;
    const stagedCount = this.staged.length;
    const missingWraps = Math.max(0, total - stagedCount);
    const missingVerifications = Math.max(0, total - this.verifications.size);
    const state = operation.state === 'committed' ? 'committed'
      : missingWraps > 0 ? 'prepared'
      : missingVerifications > 0 ? 'wraps-uploaded' : 'verified';
    return { ...operation, state, missingWraps, missingVerifications };
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    if (method === 'POST' && path === '/api/readings/rewrap/operations') {
      this.operation = {
        id: 'operation-1',
        kind: body!.kind as RewrapOperationSummary['kind'],
        state: 'prepared',
        initiatedBy: 'owner-uid',
        targetManagerIdentityIds: body!.targetManagerIdentityIds as string[],
        sessionIds: body!.sessionIds as string[],
        retireManagerIdentityId: (body!.retireManagerIdentityId as string | undefined) ?? null,
        sessionKeyHashes: body!.expectedKeyHashes as Record<string, string>,
        createdAt: '',
        committedAt: null,
        missingWraps: 0,
        missingVerifications: 0,
      };
      return this.summary() as T;
    }
    if (method === 'GET' && path === '/api/readings/rewrap/operations') {
      return { operations: this.operation && this.operation.state !== 'committed' ? [this.summary()] : [] } as T;
    }
    if (!this.operation) throw new Error('No operation');
    if (method === 'GET' && path === `/api/readings/rewrap/operations/${this.operation.id}`) {
      return this.summary() as T;
    }
    if (method === 'PUT' && path.endsWith('/key-hashes')) {
      this.operation.sessionKeyHashes = {
        ...this.operation.sessionKeyHashes,
        ...(body!.expectedKeyHashes as Record<string, string>),
      };
      return this.summary() as T;
    }
    if (method === 'PUT' && path.endsWith('/wraps')) {
      this.wrapUploads++;
      for (const wrap of body!.wraps as Staged[]) {
        this.staged = this.staged.filter(existing =>
          !(existing.sessionId === wrap.sessionId && existing.managerIdentityId === wrap.managerIdentityId));
        this.staged.push(wrap);
      }
      return this.summary() as T;
    }
    if (method === 'GET' && path.includes('/wraps?managerIdentityId=')) {
      const managerIdentityId = decodeURIComponent(path.split('managerIdentityId=')[1]);
      return { wraps: this.staged.filter(wrap => wrap.managerIdentityId === managerIdentityId) } as T;
    }
    if (method === 'POST' && path.endsWith('/verify')) {
      const { sessionId, managerIdentityId, keyHash } = body!;
      assert.equal(keyHash, this.operation.sessionKeyHashes[String(sessionId)]);
      this.verifications.add(`${String(sessionId)}:${String(managerIdentityId)}`);
      return this.summary() as T;
    }
    if (method === 'POST' && path.endsWith('/commit')) {
      const summary = this.summary();
      if (summary.state !== 'verified') throw new Error('Rewrap operation must be verified before commit');
      for (const sessionId of summary.sessionIds) {
        const current = this.sessions.get(sessionId)!;
        const wraps = this.staged.filter(wrap => wrap.sessionId === sessionId)
          .map(({ managerIdentityId, keyId, wrappedKey }) => ({ managerIdentityId, keyId, wrappedKey }));
        this.sessions.set(sessionId, { version: 2, iv: current.iv, ciphertext: current.ciphertext, wraps });
      }
      this.operation.state = 'committed';
      return this.summary() as T;
    }
    throw new Error(`Unexpected fake request: ${method} ${path}`);
  }
}

const payload = { rows: [], hourSlot: '2026-12-07T12:00:00.000Z' };
const sessionId = '11111111-2222-4333-8444-555555555555';

test('owner rewrap run commits when the acting manager is the full target set', async () => {
  const owner = await makeManager('manager-owner');
  const retained = await encryptSession(payload, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const records = [{ id: sessionId, envelope: retained }];
  const api = new FakeRewrapApi(records);
  const result = await runRewrapOperation(api, {
    kind: 'migration',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }],
    sessions: records,
  });
  assert.equal(result.state, 'committed');
  assert.deepEqual(await decryptSession(api.sessions.get(sessionId)!, owner.privateKeyPem), payload);
});

test('interrupted rewrap resumes idempotently with the same operation', async () => {
  const owner = await makeManager('manager-owner');
  const retained = await encryptSession(payload, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const records = [{ id: sessionId, envelope: retained }];
  const api = new FakeRewrapApi(records);
  // Simulate a crash after prepare but before any wrap upload.
  const prepared = await api.request<RewrapOperationSummary>('/api/readings/rewrap/operations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'migration',
      targetManagerIdentityIds: [owner.managerIdentityId],
      sessionIds: [sessionId],
    }),
  });
  assert.equal(prepared.state, 'prepared');
  assert.equal(api.sessions.get(sessionId), retained);

  const resumed = await runRewrapOperation(api, {
    kind: 'migration',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }],
    sessions: records,
    resumeOperationId: prepared.id,
  });
  assert.equal(resumed.state, 'committed');
  const uploadsAfterCommit = api.wrapUploads;
  // Re-running against a committed operation is a no-op.
  const again = await runRewrapOperation(api, {
    kind: 'migration',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }],
    sessions: records,
    resumeOperationId: prepared.id,
  });
  assert.equal(again.state, 'committed');
  assert.equal(api.wrapUploads, uploadsAfterCommit);
});

test('second manager verifies their own wrap before owner commit, without payload re-encryption', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const retained = await encryptSession(payload, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const records = [{ id: sessionId, envelope: retained }];
  const api = new FakeRewrapApi(records);
  const targets = [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ];
  const firstRun = await runRewrapOperation(api, {
    kind: 'onboarding',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets,
    sessions: records,
  });
  assert.equal(firstRun.state, 'wraps-uploaded');
  assert.equal(firstRun.missingVerifications, 1);
  // Old envelope stays authoritative and readable by the owner throughout.
  assert.equal(api.sessions.get(sessionId), retained);

  await verifyOwnRewrapWraps(api, {
    operationId: firstRun.id,
    privateKeyPem: second.privateKeyPem,
    ownManagerIdentityId: second.managerIdentityId,
    expectedKeyHashes: firstRun.sessionKeyHashes,
  });

  const committed = await runRewrapOperation(api, {
    kind: 'onboarding',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets,
    sessions: records,
    resumeOperationId: firstRun.id,
  });
  assert.equal(committed.state, 'committed');
  const updated = api.sessions.get(sessionId)!;
  assert.equal(updated.ciphertext, retained.ciphertext);
  assert.deepEqual(await decryptSession(updated, second.privateKeyPem, { managerIdentityId: second.managerIdentityId }), payload);
});

test('rewrap skips sessions the acting key cannot unwrap and rewraps the rest', async () => {
  const owner = await makeManager('manager-owner');
  const other = await makeManager('manager-other');
  const goodId = '11111111-2222-4333-8444-555555555601';
  const badId = '11111111-2222-4333-8444-555555555602';
  const good = await encryptSession(payload, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const bad = await encryptSession(payload, [{ managerIdentityId: other.managerIdentityId, publicKeyPem: other.publicKeyPem }]);
  const records = [
    { id: goodId, envelope: good },
    { id: badId, envelope: bad },
  ];
  const api = new FakeRewrapApi(records);
  const result = await runRewrapOperation(api, {
    kind: 'migration',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }],
    sessions: records,
  });
  assert.equal(result.state, 'committed');
  assert.deepEqual(result.skippedSessionIds, [badId]);
  assert.deepEqual(api.operation!.sessionIds, [goodId]);
  // The skipped session is untouched; the rewrapped one still decrypts.
  assert.equal(api.sessions.get(badId), bad);
  assert.deepEqual(await decryptSession(api.sessions.get(goodId)!, owner.privateKeyPem), payload);
});

test('a manager verifies pending wraps via verifyPendingRewrapOperations without an owner button', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const retained = await encryptSession(payload, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const records = [{ id: sessionId, envelope: retained }];
  const api = new FakeRewrapApi(records);
  const targets = [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ];
  const firstRun = await runRewrapOperation(api, {
    kind: 'onboarding',
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets,
    sessions: records,
  });
  assert.equal(firstRun.missingVerifications, 1);

  // The fake does not model the server's initiator-only commit rule, so
  // the helper's commit attempt lands here; on the real server it would
  // 403 and leave the operation `verified` for the owner's resume.
  const outcomes = await verifyPendingRewrapOperations(api, {
    privateKeyPem: second.privateKeyPem,
    ownManagerIdentityId: second.managerIdentityId,
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].id, firstRun.id);
  assert.equal(api.summary().missingVerifications, 0);
  assert.deepEqual(
    await decryptSession(api.sessions.get(sessionId)!, second.privateKeyPem, { managerIdentityId: second.managerIdentityId }),
    payload,
  );
});

test('wrap coverage helpers distinguish already-wrapped sessions from ones needing rewrap', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const envelope = await encryptSession(payload, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ]);
  assert.deepEqual(sessionWrapManagerIds(envelope).sort(), [owner.managerIdentityId, second.managerIdentityId].sort());
  assert.equal(isWrappedForAllManagers(envelope, [owner.managerIdentityId, second.managerIdentityId]), true);
  assert.equal(isWrappedForAllManagers(envelope, [owner.managerIdentityId]), true);
  assert.equal(isWrappedForAllManagers(envelope, [owner.managerIdentityId, 'manager-third']), false);
  assert.equal(isWrappedForAllManagers(envelope, []), false);
  const legacy = { version: 1, iv: envelope.iv, ciphertext: envelope.ciphertext, wrappedKey: 'legacy' } as unknown as EncryptedSession;
  assert.deepEqual(sessionWrapManagerIds(legacy), []);
  assert.equal(isWrappedForAllManagers(legacy, [owner.managerIdentityId]), false);
});

function fullPayload(): SessionPayload {
  return {
    version: 1,
    hourSlot: '2026-12-07T12:00:00.000Z',
    rows: Array.from({ length: 50 }, (_unused, index) => ({
      number: index + 1,
      temp: {
        state: 'value' as const,
        value: -10 - index,
        history: [
          { state: 'value' as const, value: -10 - index, recordedAt: '2026-12-07T12:05:00.000Z' },
          { state: 'value' as const, value: -11 - index, recordedAt: '2026-12-07T12:10:00.000Z' },
        ],
      },
      product: {
        state: 'empty' as const,
        history: [{ state: 'empty' as const, recordedAt: '2026-12-07T12:05:00.000Z' }],
      },
    })),
  };
}

/** In-memory stand-in for the server revert endpoints (#30), mirroring their version, prior-storage, and undo rules. */
class FakeRevertApi implements RewrapApi {
  envelope: EncryptedSession;
  version: number;
  priors: EncryptedSession[] = [];
  scopes: RevertScope[] = [];
  audit: Array<{ id: string; scope: RevertScope; outcome: string }> = [];

  constructor(envelope: EncryptedSession, version: number) {
    this.envelope = envelope;
    this.version = version;
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    if (method === 'PUT' && path === `/api/sessions/${sessionId}/manager-replacement`) {
      const snapshotVersion = body!.snapshotVersion as number;
      if (snapshotVersion <= this.version) {
        throw new Error('Manager replacement requires a higher snapshot version');
      }
      const scope = body!.scope as RevertScope;
      this.priors.push(this.envelope);
      this.scopes.push(scope);
      this.envelope = body!.envelope as EncryptedSession;
      this.version = snapshotVersion;
      const id = `revert-${this.audit.length + 1}`;
      this.audit.push({ id, scope, outcome: 'reverted' });
      return {
        ack: 'manager-replacement', snapshotVersion: this.version, recordingStatus: 'finalized',
        syncStatus: 'pending', finalizedAt: '2026-12-07T14:00:00.000Z', finalizationReason: 'finish',
        managerReplacement: true, scope, outcome: 'reverted', revertId: id,
      } as T;
    }
    if (method === 'POST' && path === `/api/sessions/${sessionId}/revert-undo`) {
      const prior = this.priors.pop();
      if (!prior) throw new Error('There is no revert to undo for this session');
      const scope = this.scopes.pop()!;
      this.envelope = prior;
      this.version += 1;
      const id = `revert-${this.audit.length + 1}`;
      this.audit.push({ id, scope, outcome: 'undone' });
      return {
        ack: 'revert-undo', snapshotVersion: this.version, recordingStatus: 'finalized',
        syncStatus: 'pending', finalizedAt: '2026-12-07T14:00:00.000Z', finalizationReason: 'finish',
        managerReplacement: true, scope, outcome: 'undone', revertId: id,
      } as T;
    }
    if (method === 'GET' && path === `/api/sessions/${sessionId}/reverts`) {
      return {
        sessionId, recordingStatus: 'finalized', snapshotVersion: this.version,
        reverts: this.audit.map(entry => ({
          ...entry, managerUid: 'manager-uid', managerEmail: 'manager@example.test',
          priorSnapshotVersion: null, newSnapshotVersion: null, undoneRevertId: null, changedAt: '2026-12-08T00:00:00.000Z',
        })),
      } as T;
    }
    throw new Error(`Unexpected fake request: ${method} ${path}`);
  }
}

test('applyRevertScope deletes cell, row, and session targets from the live payload (#30)', () => {
  const original = fullPayload();

  const cellReverted = applyRevertScope(original, { kind: 'cell', row: 3, field: 'temp' });
  const row3 = cellReverted.rows.find(row => row.number === 3)!;
  assert.deepEqual(row3.temp, { state: 'not-recorded', history: [] });
  assert.equal('value' in row3.temp, false);
  assert.deepEqual(row3.product, original.rows[2].product);
  assert.deepEqual(cellReverted.rows.find(row => row.number === 4), original.rows[3]);
  // The input payload is not mutated.
  assert.equal(original.rows[2].temp.state, 'value');
  assert.equal(original.rows[2].temp.history.length, 2);

  const rowReverted = applyRevertScope(original, { kind: 'row', row: 7 });
  const row7 = rowReverted.rows.find(row => row.number === 7)!;
  assert.deepEqual(row7.temp, { state: 'not-recorded', history: [] });
  assert.deepEqual(row7.product, { state: 'not-recorded', history: [] });
  assert.deepEqual(rowReverted.rows.find(row => row.number === 8), original.rows[7]);

  const sessionReverted = applyRevertScope(original, { kind: 'session' });
  assert.ok(sessionReverted.rows.every(row =>
    row.temp.state === 'not-recorded' && row.temp.history.length === 0 &&
    row.product.state === 'not-recorded' && row.product.history.length === 0));

  assert.throws(() => applyRevertScope(original, { kind: 'row', row: 51 } as RevertScope), /between 1 and 50/);
  const shortPayload: SessionPayload = { version: 1, hourSlot: original.hourSlot, rows: [original.rows[0]] };
  assert.throws(() => applyRevertScope(shortPayload, { kind: 'cell', row: 2, field: 'temp' }), /not present/);
});

test('browser revert re-encrypts for all managers and undo replays the prior payload (#30)', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const original = fullPayload();
  const live = await encryptSession(original, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]);
  const api = new FakeRevertApi(live, 4);
  const targets = [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ];

  const ack = await runSessionRevert(api, {
    sessionId, currentVersion: 4, envelope: live,
    privateKeyPem: owner.privateKeyPem, ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets, scope: { kind: 'cell', row: 3, field: 'temp' },
  }) as ManagerReplacementAck;
  assert.equal(ack.ack, 'manager-replacement');
  assert.equal(ack.snapshotVersion, 5);
  assert.notEqual(api.envelope.ciphertext, live.ciphertext);

  const revertedPayload = await decryptSession(api.envelope, second.privateKeyPem, {
    managerIdentityId: second.managerIdentityId,
  }) as SessionPayload;
  assert.deepEqual(revertedPayload.rows.find(row => row.number === 3)!.temp, { state: 'not-recorded', history: [] });
  assert.deepEqual(revertedPayload.rows.find(row => row.number === 3)!.product, original.rows[2].product);
  assert.deepEqual(revertedPayload.rows.find(row => row.number === 4)!.temp, original.rows[3].temp);

  // A stale browser still holding version 4 cannot replace the reverted blob.
  await assert.rejects(() => runSessionRevert(api, {
    sessionId, currentVersion: 4, envelope: live,
    privateKeyPem: owner.privateKeyPem, ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets, scope: { kind: 'session' },
  }), /higher snapshot version/);

  const undoAck = await runRevertUndo(api, { sessionId }) as RevertUndoAck;
  assert.equal(undoAck.ack, 'revert-undo');
  assert.equal(undoAck.snapshotVersion, 6);
  assert.deepEqual(await decryptSession(api.envelope, owner.privateKeyPem, {
    managerIdentityId: owner.managerIdentityId,
  }), original);

  const audit = await fetchRevertAudit(api, { sessionId });
  assert.deepEqual(audit.reverts.map(entry => entry.outcome), ['reverted', 'undone']);
  assert.deepEqual(audit.reverts[0].scope, { kind: 'cell', row: 3, field: 'temp' });
  await assert.rejects(() => runRevertUndo(api, { sessionId }), /no revert to undo/);
});

/** In-memory stand-in for the server bulk-revert endpoints (#31), mirroring #30 per-session rules. */
class FakeBulkRevertApi implements RewrapApi {
  sessions = new Map<string, {
    envelope: EncryptedSession; version: number; accountUid: string;
    uploadedAt: string; recordingStatus: string; priors: EncryptedSession[];
  }>();
  bulkPosts = 0;

  constructor(rows: Array<{ id: string; envelope: EncryptedSession; version: number; accountUid: string; uploadedAt: string; recordingStatus: string }>) {
    for (const row of rows) this.sessions.set(row.id, { ...row, priors: [] });
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    if (method === 'GET' && path.startsWith('/api/sessions/bulk-revert?')) {
      const query = new URLSearchParams(path.split('?')[1]);
      const accountUid = query.get('accountUid')!;
      const since = query.get('since')!;
      const sessions = [...this.sessions.entries()]
        .filter(([, row]) => row.accountUid === accountUid && row.recordingStatus === 'finalized' && row.uploadedAt >= since)
        .sort((a, b) => a[1].uploadedAt.localeCompare(b[1].uploadedAt))
        .map(([id, row]) => ({
          sessionId: id, id, accountUid: row.accountUid, hourSlot: '2026-12-11T09:00:00.000Z',
          recordingStatus: row.recordingStatus, snapshotVersion: row.version,
          finalizedAt: row.uploadedAt, uploadedAt: row.uploadedAt, updatedAt: row.uploadedAt,
        }));
      return { accountUid, since, sessions } as T;
    }
    if (method === 'POST' && path === '/api/sessions/bulk-revert') {
      this.bulkPosts++;
      const accountUid = body!.accountUid as string;
      const since = body!.since as string;
      const results = (body!.replacements as Array<Record<string, unknown>>).map(item => {
        const sessionId = item.sessionId as string;
        const row = this.sessions.get(sessionId);
        const scope = item.scope as RevertScope;
        if (!row) return { sessionId, outcome: 'rejected', code: 'not-found', scope };
        if (row.accountUid !== accountUid) return { sessionId, outcome: 'rejected', code: 'account-mismatch', scope };
        if (row.uploadedAt < since) return { sessionId, outcome: 'rejected', code: 'session-before-since', scope };
        if (row.recordingStatus !== 'finalized') return { sessionId, outcome: 'rejected', code: 'session-not-finalized', scope };
        const snapshotVersion = item.snapshotVersion as number;
        if (snapshotVersion <= row.version) {
          return { sessionId, outcome: 'rejected', code: 'snapshot-version-conflict', scope, currentVersion: row.version };
        }
        row.priors.push(row.envelope);
        row.envelope = item.envelope as EncryptedSession;
        row.version = snapshotVersion;
        return { sessionId, outcome: 'reverted', scope, snapshotVersion, revertId: `revert-${sessionId}` };
      });
      return {
        ack: 'bulk-revert', accountUid, since, results,
        revertedCount: results.filter(result => result.outcome === 'reverted').length,
        rejectedCount: results.filter(result => result.outcome === 'rejected').length,
      } as T;
    }
    const undoMatch = path.match(/^\/api\/sessions\/([^/]+)\/revert-undo$/);
    if (method === 'POST' && undoMatch) {
      const row = this.sessions.get(undoMatch[1])!;
      const prior = row.priors.pop();
      if (!prior) throw new Error('There is no revert to undo for this session');
      row.envelope = prior;
      row.version += 1;
      return {
        ack: 'revert-undo', snapshotVersion: row.version, recordingStatus: 'finalized',
        syncStatus: 'pending', finalizedAt: row.uploadedAt, finalizationReason: 'finish',
        managerReplacement: true, scope: { kind: 'session' }, outcome: 'undone', revertId: `undo-${undoMatch[1]}`,
      } as T;
    }
    throw new Error(`Unexpected fake request: ${method} ${path}`);
  }
}

test('browser bulk revert deletes the account cells per session since the chosen time and undo is per session (#31)', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const account = 'recorder@example.test';
  const since = '2026-12-11T00:00:00.000Z';
  const original = fullPayload();
  const targets = [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }];
  const ids = {
    before: '11111111-2222-4333-8444-555555555501',
    afterOne: '11111111-2222-4333-8444-555555555502',
    afterTwo: '11111111-2222-4333-8444-555555555503',
    missing: '11111111-2222-4333-8444-555555555504',
    other: '11111111-2222-4333-8444-555555555505',
  };
  const envelopes = new Map<string, EncryptedSession>();
  for (const id of Object.values(ids)) envelopes.set(id, await encryptSession(original, targets));
  const api = new FakeBulkRevertApi([
    { id: ids.before, envelope: envelopes.get(ids.before)!, version: 3, accountUid: account, uploadedAt: '2026-12-10T10:00:00.000Z', recordingStatus: 'finalized' },
    { id: ids.afterOne, envelope: envelopes.get(ids.afterOne)!, version: 1, accountUid: account, uploadedAt: '2026-12-11T10:00:00.000Z', recordingStatus: 'finalized' },
    { id: ids.afterTwo, envelope: envelopes.get(ids.afterTwo)!, version: 5, accountUid: account, uploadedAt: '2026-12-11T12:00:00.000Z', recordingStatus: 'finalized' },
    { id: ids.missing, envelope: envelopes.get(ids.missing)!, version: 1, accountUid: account, uploadedAt: '2026-12-11T13:00:00.000Z', recordingStatus: 'finalized' },
    { id: ids.other, envelope: envelopes.get(ids.other)!, version: 1, accountUid: 'recorder2@example.test', uploadedAt: '2026-12-11T11:00:00.000Z', recordingStatus: 'finalized' },
  ]);

  const candidates = await fetchBulkRevertCandidates(api, { accountUid: account, since });
  assert.deepEqual(candidates.sessions.map(entry => entry.sessionId), [ids.afterOne, ids.afterTwo, ids.missing]);

  const ack = await runBulkRevert(api, {
    accountUid: account,
    since,
    // The missing candidate deliberately has no local envelope.
    sessions: [ids.afterOne, ids.afterTwo, ids.before, ids.other].map(id => ({
      id, snapshotVersion: api.sessions.get(id)!.version, envelope: api.sessions.get(id)!.envelope,
    })),
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: [
      { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
      { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
    ],
  });
  assert.equal(ack.ack, 'bulk-revert');
  assert.equal(ack.revertedCount, 2);
  assert.equal(ack.rejectedCount, 1);
  assert.equal(ack.results.find(result => result.sessionId === ids.missing)!.code, 'missing-envelope');
  assert.equal(api.bulkPosts, 1);

  // Each reverted live blob has every cell deleted and decrypts for both managers.
  for (const [id, version] of [[ids.afterOne, 2], [ids.afterTwo, 6]] as const) {
    const row = api.sessions.get(id)!;
    assert.equal(row.version, version);
    const payload = await decryptSession(row.envelope, second.privateKeyPem, {
      managerIdentityId: second.managerIdentityId,
    }) as SessionPayload;
    assert.ok(payload.rows.every(rowItem => rowItem.temp.state === 'not-recorded' && rowItem.temp.history.length === 0 &&
      rowItem.product.state === 'not-recorded' && rowItem.product.history.length === 0));
  }
  // Before-since and other-account sessions are untouched.
  assert.equal(api.sessions.get(ids.before)!.envelope, envelopes.get(ids.before));
  assert.equal(api.sessions.get(ids.other)!.envelope, envelopes.get(ids.other));

  // Undo restores one session only; the other bulk revert stays live.
  const undoAck = await runRevertUndo(api, { sessionId: ids.afterOne }) as RevertUndoAck;
  assert.equal(undoAck.snapshotVersion, 3);
  assert.deepEqual(await decryptSession(api.sessions.get(ids.afterOne)!.envelope, owner.privateKeyPem, {
    managerIdentityId: owner.managerIdentityId,
  }), original);
  const stillReverted = await decryptSession(api.sessions.get(ids.afterTwo)!.envelope, owner.privateKeyPem, {
    managerIdentityId: owner.managerIdentityId,
  }) as SessionPayload;
  assert.ok(stillReverted.rows.every(rowItem => rowItem.temp.state === 'not-recorded'));

  // No candidates in window: no bulk upload is made.
  const empty = await runBulkRevert(api, {
    accountUid: account,
    since: '2027-01-01T00:00:00.000Z',
    sessions: [],
    privateKeyPem: owner.privateKeyPem,
    ownManagerIdentityId: owner.managerIdentityId,
    targetManagers: targets,
  });
  assert.equal(empty.revertedCount, 0);
  assert.deepEqual(empty.results, []);
  assert.equal(api.bulkPosts, 1);
  await assert.rejects(() => runBulkRevert(api, {
    accountUid: account, since: 'not-a-date', sessions: [],
    privateKeyPem: owner.privateKeyPem, ownManagerIdentityId: owner.managerIdentityId, targetManagers: targets,
  }), /valid since/);
});
