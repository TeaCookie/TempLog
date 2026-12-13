import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getManagerKeyId, SESSION_UPLOAD_SIZE } from './session-crypto.js';
import { cellKey, type SessionPayload } from './voiding.js';
import {
  countOutOfRangeReadings,
  decryptUnitTypesConfig,
  emptyUnitTypesConfig,
  encryptUnitTypesConfig,
  findOutOfRangeReadings,
  highlightForCell,
  highlightForRow,
  isValueOutOfRange,
  parseLimitInput,
  unitTypeForDoor,
  validateUnitTypesConfig,
  type UnitTypesConfig,
} from './unit-types.js';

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
  return { managerIdentityId, publicKeyPem, privateKeyPem, keyId: await getManagerKeyId(publicKeyPem) };
}

const config: UnitTypesConfig = {
  version: 1,
  types: [
    {
      id: 'freezer-type',
      name: 'FreezerSecretName',
      limits: { temp: { min: -25, max: -18 }, product: { min: -25, max: -15 } },
    },
    {
      id: 'fridge-type',
      name: 'FridgeSecretName',
      limits: { temp: { min: 0, max: 5 }, product: { min: null, max: 8 } },
    },
  ],
  doorTypes: { 'door-secret-A': 'freezer-type', 'door-secret-B': 'fridge-type' },
};

test('unit types config round-trips through the padded envelope for every manager', async () => {
  const owner = await makeManager('manager-owner');
  const second = await makeManager('manager-second');
  const encrypted = await encryptUnitTypesConfig(config, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
    { managerIdentityId: second.managerIdentityId, publicKeyPem: second.publicKeyPem },
  ]);
  assert.equal(encrypted.version, 2);
  assert.equal(encrypted.iv.length, 16);
  assert.equal(encrypted.ciphertext.length, 87_403);
  assert.equal(SESSION_UPLOAD_SIZE, 65_552);
  assert.equal(encrypted.wraps.length, 2);
  assert.equal(encrypted.wraps[0].wrappedKey.length, 342);
  assert.deepEqual(await decryptUnitTypesConfig(encrypted, owner.privateKeyPem, { managerIdentityId: owner.managerIdentityId }), config);
  assert.deepEqual(await decryptUnitTypesConfig(encrypted, second.privateKeyPem, { keyId: second.keyId }), config);
});

test('the stored envelope reveals no type names, limits, type IDs, or door IDs (#29)', async () => {
  const owner = await makeManager('manager-owner');
  const encrypted = await encryptUnitTypesConfig(config, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  const stored = JSON.stringify(encrypted);
  for (const secret of ['FreezerSecretName', 'FridgeSecretName', 'freezer-type', 'fridge-type', 'door-secret-A', 'door-secret-B']) {
    assert.equal(stored.includes(secret), false, `envelope must not contain ${secret}`);
  }
  // Limit values are short digit strings that occur by chance in random
  // base64url ciphertext. Check the JSON-number form a plaintext leak
  // would take instead, which cannot occur inside base64url text.
  for (const secret of [':-25', ':-18']) {
    assert.equal(stored.includes(secret), false, `envelope must not contain ${secret}`);
  }
});

test('a wrong manager key and tampered ciphertext cannot read the configuration', async () => {
  const owner = await makeManager('manager-owner');
  const outsider = await makeManager('manager-outsider');
  const encrypted = await encryptUnitTypesConfig(config, [
    { managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem },
  ]);
  await assert.rejects(() => decryptUnitTypesConfig(encrypted, outsider.privateKeyPem));
  const tampered = { ...encrypted, ciphertext: (encrypted.ciphertext[0] === 'A' ? 'B' : 'A') + encrypted.ciphertext.slice(1) };
  await assert.rejects(() => decryptUnitTypesConfig(tampered, owner.privateKeyPem));
});

test('validation rejects inverted limits, duplicates, and unknown door assignments', async () => {
  assert.deepEqual(validateUnitTypesConfig(emptyUnitTypesConfig()), { version: 1, types: [], doorTypes: {} });
  assert.throws(
    () => validateUnitTypesConfig({ version: 1, types: [{ id: 't', name: 'T', limits: { temp: { min: 5, max: 0 }, product: { min: null, max: null } } }], doorTypes: {} }),
    /minimum limit must not exceed/,
  );
  assert.throws(
    () => validateUnitTypesConfig({ version: 1, types: [config.types[0], config.types[0]], doorTypes: {} }),
    /duplicate/i,
  );
  assert.throws(
    () => validateUnitTypesConfig({ version: 1, types: config.types, doorTypes: { 'door-x': 'missing-type' } }),
    /unknown unit type/,
  );
  assert.throws(
    () => validateUnitTypesConfig({ version: 1, types: [{ id: 't', name: '  ', limits: { temp: { min: null, max: null }, product: { min: null, max: null } } }], doorTypes: {} }),
    /needs a name/,
  );
  assert.throws(() => validateUnitTypesConfig({ version: 2, types: [], doorTypes: {} }), /version/);
  const owner = await makeManager('manager-owner');
  await assert.rejects(
    () => encryptUnitTypesConfig(
      { version: 1, types: [{ id: 't', name: 'T', limits: { temp: { min: 5, max: 0 }, product: { min: null, max: null } } }], doorTypes: {} },
      [{ managerIdentityId: owner.managerIdentityId, publicKeyPem: owner.publicKeyPem }],
    ),
    /minimum limit must not exceed/,
  );
});

test('limit input parsing: blank is unbounded, numbers parse, junk fails', () => {
  assert.equal(parseLimitInput('', 'temp minimum'), null);
  assert.equal(parseLimitInput('   ', 'temp minimum'), null);
  assert.equal(parseLimitInput(' -18.5 ', 'temp minimum'), -18.5);
  assert.equal(parseLimitInput('+4', 'temp maximum'), 4);
  assert.throws(() => parseLimitInput('abc', 'temp minimum'), /must be a number/);
  assert.throws(() => parseLimitInput('1e999', 'temp minimum'), /must be a number/);
  assert.throws(() => parseLimitInput('--5', 'temp minimum'), /must be a number/);
});

test('range checks are inclusive at both bounds and null bounds never exclude', () => {
  const range = { min: -20, max: -15 };
  assert.equal(isValueOutOfRange(-20, range), false);
  assert.equal(isValueOutOfRange(-15, range), false);
  assert.equal(isValueOutOfRange(-17.5, range), false);
  assert.equal(isValueOutOfRange(-20.1, range), true);
  assert.equal(isValueOutOfRange(-14.9, range), true);
  assert.equal(isValueOutOfRange(999, { min: null, max: null }), false);
  assert.equal(isValueOutOfRange(-999, { min: 0, max: null }), true);
  assert.equal(isValueOutOfRange(999, { min: null, max: 8 }), true);
});

test('highlighting: empty and not-recorded are never highlighted, voided never counts', () => {
  const range = { min: -20, max: -15 };
  assert.equal(highlightForCell({ state: 'value', value: -10 }, range), 'out-of-range');
  assert.equal(highlightForCell({ state: 'value', value: -18 }, range), 'in-range');
  assert.equal(highlightForCell({ state: 'value', value: 99 }, { min: null, max: null }), 'no-limit');
  assert.equal(highlightForCell({ state: 'value', value: 99 }, null), 'no-limit');
  assert.equal(highlightForCell({ state: 'empty' }, range), 'not-a-value');
  assert.equal(highlightForCell({ state: 'not-recorded' }, range), 'not-a-value');
  assert.equal(highlightForCell({ state: 'value', value: -10 }, range, true), 'voided');
});

test('limits follow the permanent doorId across renumbering, not the row number (#28/#29 seam)', () => {
  const freezer = unitTypeForDoor(config, 'door-secret-A');
  assert.equal(freezer?.id, 'freezer-type');
  assert.equal(unitTypeForDoor(config, 'door-unassigned'), undefined);

  const tooWarmForFreezer = { state: 'value' as const, value: -10, history: [] };
  // Before renumbering the freezer door is row 3; after, it is row 7.
  // The same reading is out of range in both layouts because the doorId
  // (not the row) carries the assignment.
  const before = (row: number) => row === 3 ? 'door-secret-A' : 'door-secret-B';
  const after = (row: number) => row === 7 ? 'door-secret-A' : row === 3 ? 'door-secret-B' : undefined;
  assert.equal(highlightForRow(config, before, 3, '2026-12-07T12:00:00.000Z', 'temp', tooWarmForFreezer), 'out-of-range');
  assert.equal(highlightForRow(config, after, 7, '2026-12-08T12:00:00.000Z', 'temp', tooWarmForFreezer), 'out-of-range');
  // Row 3 is now the fridge door: -10 breaks the fridge range too, but a
  // fridge-appropriate 3 °C reading is in range here and would have been
  // out of range on the freezer door.
  const fridgeReading = { state: 'value' as const, value: 3, history: [] };
  assert.equal(highlightForRow(config, after, 3, '2026-12-08T12:00:00.000Z', 'temp', fridgeReading), 'in-range');
  assert.equal(highlightForRow(config, before, 3, '2026-12-07T12:00:00.000Z', 'temp', fridgeReading), 'out-of-range');
  // No layout mapping (or an unassigned door) means no highlight.
  assert.equal(highlightForRow(config, () => undefined, 3, '2026-12-07T12:00:00.000Z', 'temp', tooWarmForFreezer), 'no-limit');
  assert.equal(highlightForRow(config, () => 'door-unassigned', 3, '2026-12-07T12:00:00.000Z', 'temp', tooWarmForFreezer), 'no-limit');
});

const hourSlot = '2026-12-07T12:00:00.000Z';
function payloadWith(rows: SessionPayload['rows']): SessionPayload {
  return { version: 1, hourSlot, rows };
}
const valueCell = (value: number) => ({ state: 'value' as const, value, history: [{ state: 'value' as const, value, recordedAt: hourSlot }] });
const emptyCell = { state: 'empty' as const, history: [{ state: 'empty' as const, recordedAt: hourSlot }] };
const missingCell = { state: 'not-recorded' as const, history: [] };

test('session out-of-range counting includes only counted readings and names door and type', () => {
  const payload = payloadWith([
    // Row 1 -> freezer door: temp -10 is above -18 (out), product -20 in range.
    { number: 1, temp: valueCell(-10), product: valueCell(-20) },
    // Row 2 -> fridge door: temp 3 in range, product empty (never highlighted).
    { number: 2, temp: valueCell(3), product: emptyCell },
    // Row 3 -> freezer door: temp out of range but voided; product not recorded.
    { number: 3, temp: valueCell(0), product: missingCell },
  ]);
  const resolveDoorId = (row: number) => row === 2 ? 'door-secret-B' : 'door-secret-A';
  const voids = new Set([cellKey(3, 'temp')]);

  const readings = findOutOfRangeReadings(payload, config, resolveDoorId, voids);
  assert.deepEqual(readings.map(r => [r.row, r.field, r.doorId, r.unitTypeId, r.value]), [
    [1, 'temp', 'door-secret-A', 'freezer-type', -10],
  ]);
  assert.deepEqual(readings[0].range, { min: -25, max: -18 });
  assert.equal(countOutOfRangeReadings(payload, config, resolveDoorId, voids), 1);
  // Restoring the voided cell makes its reading count again.
  assert.equal(countOutOfRangeReadings(payload, config, resolveDoorId, new Set()), 2);
  // Without a door resolver nothing can be highlighted.
  assert.equal(countOutOfRangeReadings(payload, config, () => undefined, new Set()), 0);
});
