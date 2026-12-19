import {
  decryptSession,
  encryptSession,
  hashSessionKey,
  rewrapEnvelopeSessionKey,
  unwrapEnvelopeSessionKey,
  verifySessionKeyWrap,
  type EncryptedSession,
  type SessionKeyRecipient,
} from './session-crypto';
import type { ReadingField, SessionCell, SessionPayload } from './voiding';

/**
 * Browser-side driver for the atomic rewrapping operation (spec Section 12.1).
 * The acting manager browser unwraps each retained session key, uploads one
 * replacement wrap per target manager, records the SHA-256 hash of each raw
 * key, verifies its own staged wraps, and asks the server to commit. Every
 * step is idempotent: re-running after a crash uploads the same wraps again,
 * verifies again, and commits once. Old wraps stay authoritative until the
 * server commits, so records remain accessible throughout.
 */

export type RewrapApi = {
  request<T>(path: string, init?: RequestInit): Promise<T>;
};

export type RewrapKind = 'onboarding' | 'removal' | 'recovery' | 'migration';

export type RetainedSessionRecord = { id: string; envelope: EncryptedSession };

export type RewrapOperationSummary = {
  id: string;
  state: 'prepared' | 'wraps-uploaded' | 'verified' | 'committed';
  kind: RewrapKind;
  initiatedBy: string;
  targetManagerIdentityIds: string[];
  sessionIds: string[];
  retireManagerIdentityId?: string | null;
  sessionKeyHashes: Record<string, string>;
  createdAt?: string;
  committedAt?: string | null;
  missingWraps: number;
  missingVerifications: number;
  /**
   * Sessions the acting key could not unwrap, excluded from this run and
   * left stored unchanged (client-side only; never persisted server-side).
   * Present on summaries returned by runRewrapOperation in this browser.
   */
  skippedSessionIds?: string[];
};

type StagedWrap = { sessionId: string; managerIdentityId: string; keyId: string; wrappedKey: string };

/** Manager identity IDs a session envelope currently carries wraps for (v2); legacy v1 envelopes carry none in this shape. */
export function sessionWrapManagerIds(envelope: EncryptedSession): string[] {
  return envelope.version === 2 ? envelope.wraps.map(wrap => wrap.managerIdentityId) : [];
}

/** True when the envelope already has a wrap for every target manager (no rewrap needed for it). */
export function isWrappedForAllManagers(envelope: EncryptedSession, targetManagerIdentityIds: string[]): boolean {
  const wrapped = new Set(sessionWrapManagerIds(envelope));
  return targetManagerIdentityIds.length > 0 && targetManagerIdentityIds.every(id => wrapped.has(id));
}

async function unwrapLocalKeys(
  privateKeyPem: string,
  ownManagerIdentityId: string,
  sessions: RetainedSessionRecord[],
): Promise<{ rawKeys: Map<string, Uint8Array<ArrayBuffer>>; skippedSessionIds: string[] }> {
  const rawKeys = new Map<string, Uint8Array<ArrayBuffer>>();
  const skippedSessionIds: string[] = [];
  for (const session of sessions) {
    try {
      rawKeys.set(session.id, await unwrapEnvelopeSessionKey(session.envelope, privateKeyPem, {
        managerIdentityId: ownManagerIdentityId,
      }));
    } catch {
      // Sessions this key cannot unwrap (e.g. sealed for a retired key
      // generation) are skipped, not fatal: one orphaned retained
      // session must not abort rewrapping every readable session.
      skippedSessionIds.push(session.id);
    }
  }
  return { rawKeys, skippedSessionIds };
}

/** Verify the acting manager's own staged wraps hash to the expected raw-key hashes. */
export async function verifyOwnRewrapWraps(
  api: RewrapApi,
  options: {
    operationId: string;
    privateKeyPem: string;
    ownManagerIdentityId: string;
    expectedKeyHashes: Record<string, string>;
    rawKeys?: Map<string, Uint8Array<ArrayBuffer>>;
  },
): Promise<void> {
  const staged = await api.request<{ wraps: StagedWrap[] }>(
    `/api/readings/rewrap/operations/${options.operationId}/wraps?managerIdentityId=${encodeURIComponent(options.ownManagerIdentityId)}`,
  );
  for (const wrap of staged.wraps) {
    const expected = options.expectedKeyHashes[wrap.sessionId];
    if (!expected) throw new Error('Missing expected session key hash for verification.');
    const matches = options.rawKeys?.get(wrap.sessionId)
      ? (await hashSessionKey(options.rawKeys.get(wrap.sessionId)!)) === expected.toUpperCase()
      : await verifySessionKeyWrap(wrap.wrappedKey, options.privateKeyPem, expected);
    if (!matches) throw new Error(`Staged wrap for session ${wrap.sessionId} does not verify for this manager.`);
    await api.request(`/api/readings/rewrap/operations/${options.operationId}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: wrap.sessionId, managerIdentityId: wrap.managerIdentityId, keyHash: expected.toUpperCase() }),
    });
  }
}

/**
 * Run (or resume) a rewrap operation from the acting manager's browser.
 * Returns the server operation summary. Commit is attempted only after the
 * acting manager's own wraps verify; the server still requires verification
 * from the full target set before committing, so other managers must verify
 * their own wraps (see `verifyOwnRewrapWraps`) before the final commit lands.
 */
export async function runRewrapOperation(
  api: RewrapApi,
  options: {
    kind: RewrapKind;
    privateKeyPem: string;
    ownManagerIdentityId: string;
    targetManagers: SessionKeyRecipient[];
    sessions: RetainedSessionRecord[];
    retireManagerIdentityId?: string;
    resumeOperationId?: string;
    batchSize?: number;
  },
): Promise<RewrapOperationSummary> {
  if (!options.targetManagers.length) throw new Error('At least one target manager is required.');
  if (!options.sessions.length) throw new Error('There are no retained sessions to rewrap.');
  const { rawKeys, skippedSessionIds } = await unwrapLocalKeys(
    options.privateKeyPem, options.ownManagerIdentityId, options.sessions,
  );
  const rewrappableSessions = options.sessions.filter(session => rawKeys.has(session.id));
  if (!rewrappableSessions.length) {
    throw new Error('No retained sessions can be unwrapped with this key; nothing to rewrap.');
  }
  const withSkipped = (summary: RewrapOperationSummary): RewrapOperationSummary =>
    skippedSessionIds.length ? { ...summary, skippedSessionIds } : summary;

  const staged: StagedWrap[] = [];
  const expectedKeyHashes: Record<string, string> = {};
  for (const session of rewrappableSessions) {
    const { rawKeyHash, wraps } = await rewrapEnvelopeSessionKey(
      session.envelope, options.privateKeyPem, options.targetManagers,
      { managerIdentityId: options.ownManagerIdentityId },
    );
    expectedKeyHashes[session.id] = rawKeyHash;
    for (const wrap of wraps) staged.push({ sessionId: session.id, ...wrap });
  }

  const operation = options.resumeOperationId
    ? await api.request<RewrapOperationSummary>(`/api/readings/rewrap/operations/${options.resumeOperationId}`)
    : await api.request<RewrapOperationSummary>('/api/readings/rewrap/operations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: options.kind,
          targetManagerIdentityIds: options.targetManagers.map(manager => manager.managerIdentityId),
          sessionIds: rewrappableSessions.map(session => session.id),
          retireManagerIdentityId: options.retireManagerIdentityId,
          expectedKeyHashes,
        }),
      });
  if (operation.state === 'committed') return withSkipped(operation);

  // A resumed operation that already reached `verified` accepts no further
  // wrap uploads (the server rejects them in that state, #136 mock): skip
  // straight to the commit check below instead of re-staging.
  if (operation.state !== 'verified') {
    await api.request(`/api/readings/rewrap/operations/${operation.id}/key-hashes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedKeyHashes }),
    });

    const batchSize = Math.max(1, options.batchSize ?? 25);
    for (let index = 0; index < staged.length; index += batchSize) {
      await api.request(`/api/readings/rewrap/operations/${operation.id}/wraps`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wraps: staged.slice(index, index + batchSize) }),
      });
    }

    await verifyOwnRewrapWraps(api, {
      operationId: operation.id,
      privateKeyPem: options.privateKeyPem,
      ownManagerIdentityId: options.ownManagerIdentityId,
      expectedKeyHashes,
      rawKeys,
    });
  }

  const afterVerify = await api.request<RewrapOperationSummary>(`/api/readings/rewrap/operations/${operation.id}`);
  if (afterVerify.state === 'committed') return withSkipped(afterVerify);
  if (afterVerify.missingVerifications > 0) return withSkipped(afterVerify);
  const committed = await api.request<RewrapOperationSummary>(`/api/readings/rewrap/operations/${operation.id}/commit`, { method: 'POST' });
  return withSkipped(committed);
}

/**
 * Verify this manager's own staged wraps for every pending operation
 * targeting them, so an ordinary unlock completes their side of an
 * owner-initiated rewrap without a special button. Commit is attempted
 * when nothing is missing, but the server only allows the initiating
 * owner to commit, so non-initiators simply advance the operation to
 * `verified` and the owner's next run/resume commits it. Per-operation
 * failures (e.g. wraps not fully uploaded yet) skip that operation.
 */
export async function verifyPendingRewrapOperations(
  api: RewrapApi,
  options: { privateKeyPem: string; ownManagerIdentityId: string },
): Promise<RewrapOperationSummary[]> {
  const { operations } = await api.request<{ operations: RewrapOperationSummary[] }>(
    '/api/readings/rewrap/operations',
  );
  const results: RewrapOperationSummary[] = [];
  for (const operation of operations) {
    if (operation.state === 'committed') continue;
    try {
      await verifyOwnRewrapWraps(api, {
        operationId: operation.id,
        privateKeyPem: options.privateKeyPem,
        ownManagerIdentityId: options.ownManagerIdentityId,
        expectedKeyHashes: operation.sessionKeyHashes,
      });
    } catch {
      continue;
    }
    let current = await api.request<RewrapOperationSummary>(
      `/api/readings/rewrap/operations/${operation.id}`,
    ).catch(() => operation);
    if (current.state !== 'committed' && current.missingVerifications === 0) {
      try {
        current = await api.request<RewrapOperationSummary>(
          `/api/readings/rewrap/operations/${operation.id}/commit`,
          { method: 'POST' },
        );
      } catch { /* Only the initiating owner may commit; leave verified. */ }
    }
    results.push(current);
  }
  return results;
}

/**
 * Manager reverts (issue #30, spec Section 8.5). Unlike rewrapping — which
 * changes access without touching payloads — a revert decrypts the live
 * session in the manager browser, deletes the target cells so they return
 * to not-recorded with value and history removed from the live payload,
 * re-encrypts for all currently authorized managers (envelope v2, #69),
 * and uploads the replacement under a bumped snapshot version. The server
 * swaps the live blob atomically, keeps the prior ciphertext only for
 * undo until session expiry, and audits the revert (not a security event).
 * Undo replays the prior payload server-side as a new snapshot version.
 * Void annotations (#72) are separate and unaffected.
 */

export type RevertScope =
  | { kind: 'session' }
  | { kind: 'row'; row: number }
  | { kind: 'cell'; row: number; field: ReadingField };

export type ManagerReplacementAck = {
  ack: 'manager-replacement';
  snapshotVersion: number;
  recordingStatus: string;
  syncStatus: string;
  finalizedAt: string | null;
  finalizationReason: string | null;
  managerReplacement: true;
  scope?: RevertScope;
  outcome?: string;
  revertId?: string;
};

export type RevertUndoAck = {
  ack: 'revert-undo';
  snapshotVersion: number;
  recordingStatus: string;
  syncStatus: string;
  finalizedAt: string | null;
  finalizationReason: string | null;
  managerReplacement: true;
  scope?: RevertScope;
  outcome?: string;
  revertId?: string;
  undoneRevertId?: string;
};

export type RevertAuditEntry = {
  id: string;
  managerUid: string;
  managerEmail: string | null;
  scope: RevertScope;
  outcome: 'reverted' | 'undone' | 'rejected';
  priorSnapshotVersion: number | null;
  newSnapshotVersion: number | null;
  undoneRevertId: string | null;
  changedAt: string | null;
};

function assertRevertScope(scope: RevertScope): void {
  if (!scope || typeof scope !== 'object') throw new Error('A revert scope is required.');
  if (scope.kind === 'session') return;
  if (scope.kind !== 'row' && scope.kind !== 'cell') {
    throw new Error('A revert scope must be a session, a row, or a cell.');
  }
  if (!Number.isInteger(scope.row) || scope.row < 1 || scope.row > 50) {
    throw new Error('A revert row must be between 1 and 50.');
  }
  if (scope.kind === 'cell' && scope.field !== 'temp' && scope.field !== 'product') {
    throw new Error('A revert cell field must be temp or product.');
  }
}

/**
 * Delete the scoped cells from a decrypted payload, returning a new
 * payload. Reverted cells become not-recorded with empty history and no
 * value, so the deletion is inside the encrypted blob itself — not a
 * metadata-only annotation. The input payload is not mutated.
 */
export function applyRevertScope(payload: SessionPayload, scope: RevertScope): SessionPayload {
  assertRevertScope(scope);
  if ((scope.kind === 'row' || scope.kind === 'cell') &&
    !payload.rows.some(row => row.number === scope.row)) {
    throw new Error(`Row ${scope.row} is not present in this session payload.`);
  }
  const clearedCell = (): SessionCell => ({ state: 'not-recorded', history: [] });
  const rows = payload.rows.map(row => {
    if (scope.kind === 'session') return { number: row.number, temp: clearedCell(), product: clearedCell() };
    if (row.number !== scope.row) return row;
    if (scope.kind === 'row') return { number: row.number, temp: clearedCell(), product: clearedCell() };
    return scope.field === 'temp'
      ? { number: row.number, temp: clearedCell(), product: row.product }
      : { number: row.number, temp: row.temp, product: clearedCell() };
  });
  return { version: 1, hourSlot: payload.hourSlot, rows };
}

/**
 * Run a revert from the acting manager's browser: decrypt the current
 * envelope, delete the scoped cells, re-encrypt for every target manager,
 * and upload under `currentVersion + 1`. The server rejects drafts and
 * any version that is not strictly higher than the live version. Returns
 * the server acknowledgement (`ack: 'manager-replacement'`).
 */
export async function runSessionRevert(
  api: RewrapApi,
  options: {
    sessionId: string;
    currentVersion: number;
    envelope: EncryptedSession;
    privateKeyPem: string;
    ownManagerIdentityId: string;
    targetManagers: SessionKeyRecipient[];
    scope: RevertScope;
  },
): Promise<ManagerReplacementAck> {
  assertRevertScope(options.scope);
  if (!Number.isInteger(options.currentVersion) || options.currentVersion < 0) {
    throw new Error('A valid current snapshot version is required to revert.');
  }
  const payload = await decryptSession(options.envelope, options.privateKeyPem, {
    managerIdentityId: options.ownManagerIdentityId,
  }) as SessionPayload;
  const reverted = applyRevertScope(payload, options.scope);
  const envelope = await encryptSession(reverted, options.targetManagers);
  return api.request<ManagerReplacementAck>(`/api/sessions/${options.sessionId}/manager-replacement`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshotVersion: options.currentVersion + 1, envelope, scope: options.scope }),
  });
}

/** Undo the latest revert for a session; the server replays the prior payload as a new snapshot version. */
export async function runRevertUndo(
  api: RewrapApi,
  options: { sessionId: string },
): Promise<RevertUndoAck> {
  return api.request<RevertUndoAck>(`/api/sessions/${options.sessionId}/revert-undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

/**
 * Bulk revert (issue #31, spec Section 8.5): revert every finalized upload
 * of one account since a chosen time, reusing the #30 per-session mechanism.
 * The server lists the candidates (finalized, uploaded at or after `since`,
 * where `since` compares against the server upload time) and applies each
 * replacement under a bumped snapshot version with the prior ciphertext
 * kept only for undo until session expiry. This browser driver decrypts
 * each candidate envelope it was given, deletes the account's cells by
 * applying the whole-session scope, re-encrypts for all target managers,
 * and uploads all replacements in one bulk request; the server still
 * checks account, since, finalized state, and version per session inside
 * each per-session transaction, so a stale or out-of-window candidate is
 * rejected per session without affecting the others. Undo remains the
 * per-session POST /:id/revert-undo (`runRevertUndo`) until expiry.
 */

export type BulkRevertCandidate = {
  sessionId: string;
  id?: string;
  accountUid: string;
  hourSlot: string | null;
  recordingStatus: string;
  snapshotVersion: number;
  finalizedAt: string | null;
  uploadedAt: string | null;
  updatedAt: string | null;
};

export type BulkRevertSessionRecord = {
  id: string;
  accountId?: string;
  snapshotVersion: number;
  envelope: EncryptedSession;
  uploadedAt?: string | null;
  recordingStatus?: string;
};

export type BulkRevertResult = {
  sessionId: string;
  outcome: 'reverted' | 'rejected';
  code?: string;
  snapshotVersion?: number;
  revertId?: string;
  scope?: RevertScope;
  currentVersion?: number;
};

export type BulkRevertAck = {
  ack: 'bulk-revert';
  accountUid: string;
  since: string;
  results: BulkRevertResult[];
  revertedCount: number;
  rejectedCount: number;
};

/** List the finalized uploads of one account at or after `since` (ISO time or Date). */
export async function fetchBulkRevertCandidates(
  api: RewrapApi,
  options: { accountUid: string; since: string | Date },
): Promise<{ accountUid: string; since: string; sessions: BulkRevertCandidate[] }> {
  const since = options.since instanceof Date ? options.since.toISOString() : options.since;
  return api.request(
    `/api/sessions/bulk-revert?accountUid=${encodeURIComponent(options.accountUid)}&since=${encodeURIComponent(since)}`,
  );
}

/**
 * Run a bulk revert from the acting manager's browser. Candidates come from
 * the server list above; each candidate's envelope must be present in
 * `sessions` (the decrypted-session records the manager already loaded).
 * A candidate without a local envelope is reported as rejected with code
 * `missing-envelope` and is not uploaded. When the server lists no
 * candidates, no upload is made and an empty bulk ack is returned.
 */
export async function runBulkRevert(
  api: RewrapApi,
  options: {
    accountUid: string;
    since: string | Date;
    sessions: BulkRevertSessionRecord[];
    privateKeyPem: string;
    ownManagerIdentityId: string;
    targetManagers: SessionKeyRecipient[];
  },
): Promise<BulkRevertAck> {
  const since = options.since instanceof Date ? options.since.toISOString() : options.since;
  if (!options.accountUid) throw new Error('An account is required to bulk-revert its uploads.');
  if (Number.isNaN(Date.parse(since))) throw new Error('A valid since time is required to bulk-revert uploads.');
  const candidates = await fetchBulkRevertCandidates(api, { accountUid: options.accountUid, since });
  const byId = new Map(options.sessions.map(record => [record.id, record]));
  const replacements: Array<Record<string, unknown>> = [];
  const localResults: BulkRevertResult[] = [];
  for (const candidate of candidates.sessions ?? []) {
    const record = byId.get(candidate.sessionId);
    if (!record) {
      localResults.push({ sessionId: candidate.sessionId, outcome: 'rejected', code: 'missing-envelope', scope: { kind: 'session' } });
      continue;
    }
    const payload = await decryptSession(record.envelope, options.privateKeyPem, {
      managerIdentityId: options.ownManagerIdentityId,
    }) as SessionPayload;
    const reverted = applyRevertScope(payload, { kind: 'session' });
    const envelope = await encryptSession(reverted, options.targetManagers);
    replacements.push({
      sessionId: candidate.sessionId,
      snapshotVersion: candidate.snapshotVersion + 1,
      envelope,
      scope: { kind: 'session' },
    });
  }
  if (!replacements.length) {
    return {
      ack: 'bulk-revert', accountUid: options.accountUid, since,
      results: localResults, revertedCount: 0, rejectedCount: localResults.length,
    };
  }
  // The server accepts at most 100 replacements per request and each
  // envelope is ~90 KB, so upload in batches of 10 and aggregate the
  // per-session results; application stays per-session either way.
  const batchSize = 10;
  const serverResults: BulkRevertResult[] = [];
  for (let index = 0; index < replacements.length; index += batchSize) {
    const ack = await api.request<BulkRevertAck>('/api/sessions/bulk-revert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountUid: options.accountUid, since, replacements: replacements.slice(index, index + batchSize) }),
    });
    serverResults.push(...(ack.results ?? []));
  }
  const results = [...localResults, ...serverResults];
  return {
    ack: 'bulk-revert',
    accountUid: options.accountUid,
    since,
    results,
    revertedCount: results.filter(result => result.outcome === 'reverted').length,
    rejectedCount: results.filter(result => result.outcome === 'rejected').length,
  };
}

/** Load the revert audit history retained with a session (no ciphertext material is returned). */
export async function fetchRevertAudit(
  api: RewrapApi,
  options: { sessionId: string },
): Promise<{ sessionId: string; recordingStatus: string; snapshotVersion: number; reverts: RevertAuditEntry[] }> {
  return api.request(`/api/sessions/${options.sessionId}/reverts`);
}
