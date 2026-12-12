import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptSession, encryptSession, getManagerKeyId, type EncryptedSession } from './session-crypto.js';
import {
  runRewrapOperation,
  verifyOwnRewrapWraps,
  type RewrapApi,
  type RewrapOperationSummary,
  type RetainedSessionRecord,
} from './rewrap-client.js';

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
