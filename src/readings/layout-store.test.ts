import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decryptLayout,
  encryptLayout,
  fetchDecryptedLayouts,
  saveEncryptedLayout,
  type LayoutApi,
  type StoredLayoutRecord,
} from './layout-store.js';
import { encryptSession, getManagerKeyId, type EncryptedSession } from './session-crypto.js';
import type { LayoutVersion } from './layouts.js';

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
  const privateKeyPem = pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY');
  return {
    managerIdentityId,
    publicKeyPem,
    privateKeyPem,
    keyId: await getManagerKeyId(publicKeyPem),
  };
}

function layout(layoutVersion: number, effectiveFrom: string, row: number): LayoutVersion {
  return {
    version: 2,
    layoutVersion,
    effectiveFrom,
    unitTypes: [{
      id: 'cooler-type',
      name: 'Cooler secret type',
      limits: { temp: { min: 0, max: 5 }, product: { min: null, max: 8 } },
    }],
    sections: [{ name: 'Coolers secret label', fromRow: row, toRow: row, unitTypeId: 'cooler-type' }],
  };
}

test('layout encryption is fixed-size, opaque, and decryptable by every wrapped manager', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const recipients = [owner, second].map(manager => ({
    managerIdentityId: manager.managerIdentityId,
    publicKeyPem: manager.publicKeyPem,
  }));
  const small = layout(1, '2026-01-01T00:00:00.000Z', 1);
  // One section plus many more sections must not change the stored size.
  const manySections: LayoutVersion = {
    ...layout(1, '2026-01-01T00:00:00.000Z', 1),
    sections: Array.from({ length: 50 }, (_, index) => ({
      name: `Section number ${index + 1}`,
      fromRow: index + 1,
      toRow: index + 1,
      unitTypeId: 'cooler-type',
    })),
  };
  for (const candidate of [small, manySections]) {
    const envelope = await encryptLayout(candidate, recipients);
    assert.equal(envelope.version, 2);
    assert.equal(envelope.ciphertext.length, 87_403);
    assert.equal(envelope.iv.length, 16);
    assert.equal(envelope.wraps.length, 2);
    const serialized = JSON.stringify(envelope);
    assert.equal(serialized.includes('Coolers secret label'), false);
    assert.equal(serialized.includes('Cooler secret type'), false);
    assert.equal(serialized.includes('cooler-type'), false);
  }
  const envelope = await encryptLayout(small, recipients);
  assert.deepEqual(
    await decryptLayout(envelope, owner.privateKeyPem, { managerIdentityId: owner.managerIdentityId }),
    small,
  );
  assert.deepEqual(await decryptLayout(envelope, second.privateKeyPem, { keyId: second.keyId }), small);
});

test('a wrong manager key and tampered envelopes cannot read a layout', async () => {
  const owner = await makeManager('manager-owner');
  const outsider = await makeManager('manager-outsider');
  const envelope = await encryptLayout(layout(1, '2026-01-01T00:00:00.000Z', 1), [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptLayout(envelope, outsider.privateKeyPem));
  const tampered = {
    ...envelope,
    ciphertext: (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1),
  };
  await assert.rejects(() => decryptLayout(tampered, owner.privateKeyPem));
});

test('decryptLayout rejects encrypted plaintext that is not a valid layout', async () => {
  const owner = await makeManager('manager-owner');
  const invalid = layout(1, '2026-01-01T00:00:00.000Z', 1);
  invalid.sections[0] = { ...invalid.sections[0], unitTypeId: 'missing-type' };
  const envelope = await encryptSession(invalid, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptLayout(envelope, owner.privateKeyPem), /unit type defined/);
  await assert.rejects(
    () => encryptLayout(invalid, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]),
    /unit type defined/,
  );
  // Old-shape (#28 door) plaintext fails validation too: no compatibility.
  const oldShape = {
    version: 1,
    layoutVersion: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    housings: [{ housingId: 'h1', label: 'North' }],
    doors: [{ doorId: 'd1', label: 'Door A', housingId: 'h1' }],
    rowToDoor: [{ row: 1, doorId: 'd1' }],
  };
  const oldEnvelope = await encryptSession(oldShape, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptLayout(oldEnvelope, owner.privateKeyPem), /version must be 2/);
});

test('save and fetch round-trip through the API and sort by effective date', async () => {
  const owner = await makeManager('manager-owner');
  const stored: StoredLayoutRecord[] = [];
  const api: LayoutApi = {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      if (path.startsWith('/api/layouts') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { envelope: EncryptedSession };
        const record: StoredLayoutRecord = {
          id: `layout-${stored.length + 1}`,
          layoutVersion: stored.length + 1,
          envelope: body.envelope,
        };
        stored.push(record);
        return {
          ack: 'layout-saved',
          id: record.id,
          layoutVersion: record.layoutVersion,
          layout: record,
        } as T;
      }
      if (path.startsWith('/api/layouts')) {
        const filtering = path.includes('managerIdentityId=manager-owner');
        return {
          layouts: stored.map(record => filtering && record.envelope.version === 2
            ? { ...record, envelope: { ...record.envelope, wraps: record.envelope.wraps.filter(wrap => wrap.managerIdentityId === 'manager-owner') } }
            : record),
        } as T;
      }
      throw new Error(`Unexpected path ${path}`);
    },
  };
  const recipients = [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }];
  // Save the February re-ranging first; fetch must still order by effectiveFrom.
  const feb = layout(2, '2026-02-01T00:00:00.000Z', 5);
  const jan = layout(1, '2026-01-01T00:00:00.000Z', 1);
  const ack = await saveEncryptedLayout(api, feb, recipients);
  assert.equal(ack.ack, 'layout-saved');
  assert.equal(ack.layoutVersion, 1);
  await saveEncryptedLayout(api, jan, recipients);
  assert.equal(stored[0].envelope.ciphertext.length, 87_403);

  const fetched = await fetchDecryptedLayouts(api, {
    privateKeyPem: owner.privateKeyPem,
    managerIdentityId: owner.managerIdentityId,
  });
  assert.equal(fetched.failed, 0);
  assert.deepEqual(fetched.layouts, [jan, feb]);

  // A corrupt stored envelope counts as failed instead of hiding the rest.
  stored.push({
    id: 'layout-corrupt',
    layoutVersion: 3,
    envelope: {
      version: 2,
      iv: 'I'.repeat(16),
      ciphertext: 'A'.repeat(87_403),
      wraps: stored[0].envelope.version === 2 ? stored[0].envelope.wraps : [],
    },
  });
  const withCorrupt = await fetchDecryptedLayouts(api, { privateKeyPem: owner.privateKeyPem });
  assert.equal(withCorrupt.failed, 1);
  assert.deepEqual(withCorrupt.layouts, [jan, feb]);
});
