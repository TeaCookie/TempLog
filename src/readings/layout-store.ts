import {
  decryptSession,
  encryptSession,
  type EncryptedSession,
  type EncryptedSessionV2,
  type SessionKeyRecipient,
  type WrapSelector,
} from './session-crypto';
import {
  assertValidLayoutVersion,
  sortLayoutVersions,
  type LayoutVersion,
} from './layouts';

/**
 * Encrypted, admin-only layout store client (issue #28).
 *
 * Layout versions reuse the session envelope (v2): a fresh AES-256-GCM
 * key over the fixed 64 KiB padded plaintext, wrapped per manager with
 * RSA-OAEP. The server therefore stores one opaque fixed-size blob per
 * version and cannot learn door or housing labels, row mappings, row
 * counts, or effective dates. Only manager identities may call the
 * `/api/layouts` routes; recorder tokens are rejected server-side, so
 * layout plaintext never reaches a recorder device.
 *
 * The server assigns a monotonic storage `layoutVersion` sequence per
 * saved envelope for ordering fetches. That storage sequence is distinct
 * from the plaintext `LayoutVersion.layoutVersion`, which managers set
 * (next integer after the latest loaded version) and order history by
 * `effectiveFrom`.
 */

export type LayoutApi = {
  request<T>(path: string, init?: RequestInit): Promise<T>;
};

/** One stored layout envelope as returned by the server (no plaintext fields). */
export type StoredLayoutRecord = {
  id: string;
  layoutVersion: number;
  envelope: EncryptedSession;
  createdAt?: string;
  updatedAt?: string;
};

export type LayoutSaveAck = {
  ack: 'layout-saved';
  id: string;
  layoutVersion: number;
  layout: StoredLayoutRecord;
};

/** Validate, then encrypt a layout version for every recipient manager. */
export async function encryptLayout(
  layout: LayoutVersion,
  recipients: SessionKeyRecipient[],
): Promise<EncryptedSessionV2> {
  assertValidLayoutVersion(layout);
  return encryptSession(layout, recipients);
}

/** Decrypt a layout envelope in the manager browser and validate its contents. */
export async function decryptLayout(
  envelope: EncryptedSession,
  privateKeyPem: string,
  selector?: WrapSelector,
): Promise<LayoutVersion> {
  const payload = await decryptSession(envelope, privateKeyPem, selector);
  assertValidLayoutVersion(payload);
  return payload;
}

/**
 * Save one new immutable layout version. Corrections and renumbering are
 * new versions with a later `effectiveFrom`; stored versions are never
 * updated in place, so history resolution against old versions is stable.
 */
export async function saveEncryptedLayout(
  api: LayoutApi,
  layout: LayoutVersion,
  recipients: SessionKeyRecipient[],
): Promise<LayoutSaveAck> {
  const envelope = await encryptLayout(layout, recipients);
  return api.request<LayoutSaveAck>('/api/layouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelope }),
  });
}

/**
 * Fetch and decrypt every stored layout version. Envelopes this manager
 * cannot decrypt (or whose plaintext fails validation) are skipped and
 * counted in `failed`, mirroring the session list behaviour; the valid
 * versions are returned sorted by effective date for resolution.
 */
export async function fetchDecryptedLayouts(
  api: LayoutApi,
  options: { privateKeyPem: string; managerIdentityId?: string },
): Promise<{ layouts: LayoutVersion[]; failed: number }> {
  const path = options.managerIdentityId
    ? '/api/layouts?managerIdentityId=' + encodeURIComponent(options.managerIdentityId)
    : '/api/layouts';
  const result = await api.request<{ layouts?: StoredLayoutRecord[] }>(path);
  const records = result.layouts ?? [];
  const selector: WrapSelector | undefined = options.managerIdentityId
    ? { managerIdentityId: options.managerIdentityId }
    : undefined;
  const decrypted = await Promise.all(records.map(async record => {
    try {
      return await decryptLayout(record.envelope, options.privateKeyPem, selector);
    } catch { return null; }
  }));
  const layouts = decrypted.filter((layout): layout is LayoutVersion => layout !== null);
  return { layouts: sortLayoutVersions(layouts), failed: records.length - layouts.length };
}
