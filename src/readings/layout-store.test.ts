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
    version: 1,
    layoutVersion,
    effectiveFrom,
    housings: [{ housingId: 'housing-north', label: 'North bank secret label' }],
    doors: [{ doorId: 'door-a', label: 'Cooler A secret label', housingId: 'housing-north' }],
    rowToDoor: [{ row, doorId: 'door-a' }],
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
  // Same door set plus many more doors must not change the stored size.
  const manyDoors: LayoutVersion = {
    ...layout(1, '2026-01-01T00:00:00.000Z', 1),
    doors: Array.from({ length: 50 }, (_, index) => ({
      doorId: `door-${index + 1}`,
      label: `Door number ${index + 1}`,
      housingId: 'housing-north',
    })),
    rowToDoor: Array.from({ length: 50 }, (_, index) => ({ row: index + 1, doorId: `door-${index + 1}` })),
  };
  for (const candidate of [small, manyDoors]) {
    const envelope = await encryptLayout(candidate, recipients);
    assert.equal(envelope.version, 2);
    assert.equal(envelope.ciphertext.length, 87_403);
    assert.equal(envelope.iv.length, 16);
    assert.equal(envelope.wraps.length, 2);
    const serialized = JSON.stringify(envelope);
    assert.equal(serialized.includes('North bank secret label'), false);
    assert.equal(serialized.includes('Cooler A secret label'), false);
    assert.equal(serialized.includes('housing-north'), false);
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
  invalid.doors[0] = { ...invalid.doors[0], housingId: 'missing-housing' };
  const envelope = await encryptSession(invalid, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptLayout(envelope, owner.privateKeyPem), /known housing/);
  await assert.rejects(
    () => encryptLayout(invalid, [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }]),
    /known housing/,
  );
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
  // Save the February renumbering first; fetch must still order by effectiveFrom.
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
