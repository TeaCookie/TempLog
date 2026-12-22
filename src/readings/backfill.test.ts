import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBackfillPayload,
  formatBackfillProvenance,
  hourOptionsForUtcDay,
  hourSlotHasSession,
  isBackfilledPayload,
  parseBackfillCellInput,
  validateBackfillHourSlot,
  type BackfillCellInput,
  type BackfillRowInput,
} from './backfill.js';
import { buildHourlySeries, type HourlySessionInput } from './hourly-view.js';
import { isSessionPayload } from './history-graph.js';
import { decryptSession, encryptSession, getManagerKeyId } from './session-crypto.js';
import { buildCsvExport, buildJsonExport } from './data-export.js';
import type { SessionPayload } from './voiding.js';

const SLOT = '2026-12-07T10:00:00.000Z';
const ENTRY_TIME = '2026-12-08T09:15:00.000Z';

function rowsWith(first: Partial<BackfillRowInput>): BackfillRowInput[] {
  const blank: BackfillCellInput = { kind: 'not-recorded' };
  return Array.from({ length: 50 }, (_, index) => index === 0
    ? {
        temp: first.temp ?? blank,
        product: first.product ?? blank,
      }
    : { temp: blank, product: blank });
}

function backfilledPayload(): SessionPayload {
  return buildBackfillPayload({
    hourSlot: SLOT,
    rows: rowsWith({
      temp: { kind: 'value', value: -16.5 },
      product: { kind: 'empty' },
    }),
    enteredByManagerUid: 'manager-uid-1',
    entryTime: ENTRY_TIME,
    enteredForRecorderUid: 'recorder-uid-9',
    note: 'paper sheet 12',
  });
}

test('backfill payload stamps every recorded cell exactly at the hour-slot start', () => {
  const payload = backfilledPayload();
  assert.equal(payload.hourSlot, SLOT);
  assert.equal(payload.rows.length, 50);
  assert.deepEqual(payload.rows[0].temp, {
    state: 'value',
    value: -16.5,
    history: [{ state: 'value', value: -16.5, recordedAt: SLOT }],
  });
  assert.deepEqual(payload.rows[0].product, {
    state: 'empty',
    history: [{ state: 'empty', recordedAt: SLOT }],
  });
  assert.deepEqual(payload.rows[1].temp, { state: 'not-recorded', history: [] });
  assert.deepEqual(payload.backfill, {
    backfilledFromPaper: true,
    readingTime: SLOT,
    entryTime: ENTRY_TIME,
    enteredByManagerUid: 'manager-uid-1',
    enteredForRecorderUid: 'recorder-uid-9',
    note: 'paper sheet 12',
  });
  assert.equal(isSessionPayload(payload), true);
  assert.equal(isBackfilledPayload(payload), true);
  assert.match(formatBackfillProvenance(payload.backfill!), /Backfilled from paper/);
});

test('backfill payload omits optional provenance fields when not supplied', () => {
  const payload = buildBackfillPayload({
    hourSlot: SLOT,
    rows: rowsWith({}),
    enteredByManagerUid: 'manager-uid-1',
    entryTime: ENTRY_TIME,
  });
  assert.deepEqual(payload.backfill, {
    backfilledFromPaper: true,
    readingTime: SLOT,
    entryTime: ENTRY_TIME,
    enteredByManagerUid: 'manager-uid-1',
  });
  assert.throws(
    () => buildBackfillPayload({
      hourSlot: '2026-12-07T10:30:00.000Z',
      rows: rowsWith({}),
      enteredByManagerUid: 'manager-uid-1',
      entryTime: ENTRY_TIME,
    }),
    /whole hour/,
  );
});

test('old payloads without provenance still load and are not backfilled', () => {
  const legacy: SessionPayload = {
    version: 1,
    hourSlot: SLOT,
    rows: Array.from({ length: 50 }, (_, index) => ({
      number: index + 1,
      temp: { state: 'value' as const, value: -10, history: [{ state: 'value' as const, value: -10, recordedAt: '2026-12-07T10:05:00.000Z' }] },
      product: { state: 'empty' as const, history: [{ state: 'empty' as const, recordedAt: '2026-12-07T10:05:00.000Z' }] },
    })),
  };
  assert.equal(isSessionPayload(legacy), true);
  assert.equal(isBackfilledPayload(legacy), false);
  const series = buildHourlySeries([{ sessionId: 'legacy', hourSlot: SLOT, payload: legacy }], 1);
  assert.equal(series[0].backfilled, false);
  assert.equal(series[0].backfill, undefined);
});

test('provenance round-trips through session-crypto decrypt', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
  const binary = String.fromCharCode(...new Uint8Array(spki));
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${btoa(binary).match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----`;
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const privateBinary = String.fromCharCode(...new Uint8Array(pkcs8));
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(privateBinary).match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----`;
  const payload = backfilledPayload();
  const envelope = await encryptSession(payload, [
    { managerIdentityId: 'manager-identity-1', publicKeyPem, keyId: await getManagerKeyId(publicKeyPem) },
  ]);
  const decrypted = await decryptSession(envelope, privateKeyPem, { managerIdentityId: 'manager-identity-1' }) as SessionPayload;
  assert.deepEqual(decrypted, payload);
  assert.equal(isBackfilledPayload(decrypted), true);
  assert.equal(decrypted.backfill?.readingTime, SLOT);
  assert.equal(decrypted.backfill?.entryTime, ENTRY_TIME);
});

test('hourly view highlights the backfilled column and shows provenance', () => {
  const payload = backfilledPayload();
  const input: HourlySessionInput = { sessionId: 'backfill-1', hourSlot: SLOT, payload };
  const series = buildHourlySeries([input], 1);
  assert.equal(series.length, 1);
  assert.equal(series[0].backfilled, true);
  assert.equal(series[0].backfill?.enteredByManagerUid, 'manager-uid-1');
  assert.equal(series[0].temp.kind, 'value');
  // A different row in the same backfilled hour shares the column highlight.
  const otherRow = buildHourlySeries([input], 2);
  assert.equal(otherRow[0].backfilled, true);
  assert.equal(otherRow[0].temp.kind, 'gap');
});

test('frozen merge rule: in-hour recording beats hour-start backfill per field independently', () => {
  const backfill = backfilledPayload();
  const normalRows: SessionPayload['rows'] = Array.from({ length: 50 }, (_, index) => ({
    number: index + 1,
    temp: index === 0
      ? { state: 'value', value: -99, history: [{ state: 'value' as const, value: -99, recordedAt: '2026-12-07T10:05:00.000Z' }] }
      : { state: 'not-recorded' as const, history: [] },
    product: { state: 'not-recorded', history: [] },
  }));
  const normal: SessionPayload = { version: 1, hourSlot: SLOT, rows: normalRows };
  const series = buildHourlySeries([
    { sessionId: 'backfill-1', hourSlot: SLOT, payload: backfill },
    { sessionId: 'normal-1', hourSlot: SLOT, payload: normal },
  ], 1);
  const temp = series[0].temp;
  assert.equal(temp.kind, 'value');
  if (temp.kind === 'value') {
    assert.equal(temp.value, -99);
    assert.equal(temp.sessionId, 'normal-1');
  }
  // Product only exists in the backfill, so the backfill value wins there.
  assert.equal(series[0].product.kind, 'empty');
  if (series[0].product.kind === 'empty') assert.equal(series[0].product.sessionId, 'backfill-1');
});

test('provenance never appears in CSV or JSON export', () => {
  const payload = backfilledPayload();
  const inputs = [{ sessionId: 'session-1', hourSlot: SLOT, payload }];
  const csv = buildCsvExport(inputs, { exportedAt: ENTRY_TIME });
  const json = buildJsonExport(inputs, { exportedAt: ENTRY_TIME });
  for (const content of [csv, json]) {
    assert.equal(content.includes('backfill'), false);
    assert.equal(content.includes('Backfilled'), false);
    assert.equal(content.includes('manager-uid-1'), false);
    assert.equal(content.includes('paper sheet 12'), false);
  }
  // Values still export normally at the hour-start reading time.
  assert.match(json, /-16\.5/);
});

test('slot validation refuses future, current, non-whole, and out-of-retention hours', () => {
  const now = new Date('2026-12-07T12:34:56.000Z');
  assert.deepEqual(validateBackfillHourSlot(SLOT, now), { ok: true, hourSlot: SLOT });
  assert.equal(validateBackfillHourSlot('2026-12-07T12:00:00.000Z', now).ok, false);
  const future = validateBackfillHourSlot('2026-12-07T13:00:00.000Z', now);
  assert.equal(future.ok, false);
  if (!future.ok) assert.equal(future.code, 'hour-slot-in-future');
  const partial = validateBackfillHourSlot('2026-12-07T10:30:00.000Z', now);
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.equal(partial.code, 'invalid-hour-slot');
  const old = validateBackfillHourSlot('2026-09-07T10:00:00.000Z', now);
  assert.equal(old.ok, false);
  if (!old.ok) assert.equal(old.code, 'hour-slot-out-of-retention');
  // Exactly at the 90-day cutoff is still retained (strict comparison).
  const wholeHourNow = new Date('2026-12-07T12:00:00.000Z');
  const cutoffSlot = new Date(wholeHourNow.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
  assert.equal(validateBackfillHourSlot(cutoffSlot, wholeHourNow).ok, true);
  const beforeCutoff = new Date(Date.parse(cutoffSlot) - 60 * 60 * 1000).toISOString();
  assert.equal(validateBackfillHourSlot(beforeCutoff, wholeHourNow).ok, false);
});

test('missing-hour picker marks hours that already have a session', () => {
  const existing = [SLOT, '2026-12-07T11:00:00.000Z'];
  assert.equal(hourSlotHasSession(existing, SLOT), true);
  assert.equal(hourSlotHasSession(existing, '2026-12-07T09:00:00.000Z'), false);
  const options = hourOptionsForUtcDay('2026-12-07', existing);
  assert.equal(options.length, 24);
  assert.equal(options[10].hasSession, true);
  assert.equal(options[9].hasSession, false);
  assert.equal(options[10].label, '10:00');
});

test('cell input parsing accepts numbers, blanks, and rejects non-numbers', () => {
  assert.equal(parseBackfillCellInput(' -16.5 '), -16.5);
  assert.equal(parseBackfillCellInput(''), null);
  assert.equal(parseBackfillCellInput('abc'), 'invalid');
});
