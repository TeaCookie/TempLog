// Previous-month measurement seed for the local emulator stack.
//
// Runs automatically at app-container startup (see compose.yaml, after
// mock-auth-sync). It is also runnable manually:
//
//   npm run seed:previous-month            # insert missing sessions
//   npm run seed:previous-month -- --replace  # delete + re-seed the window
//
// What it generates, deterministically (fixed-seed PRNGs keyed per ISO
// week / hour slot, so restarts and a sliding window never reshuffle
// already-seeded slots):
//
//   * Window: the trailing month ending yesterday (today minus one
//     calendar month .. yesterday, UTC).
//   * Sessions: weekdays 07:00-22:00 (hour starts 7..21), weekends
//     10:00-18:00 (hour starts 10..17), UTC — the container/app
//     convention; there is no per-site timezone in the schema.
//   * Rows 1-20 (freezers): temp uniform in [-28, -14].
//     Rows 21-40 (fridges): temp uniform in [-0.5, 8].
//     Each temp value has a 10% chance of reading 20% hotter
//     (negatives x0.8, non-negatives x1.2, before 1-decimal rounding).
//   * Product temp = unit temp + uniform [0, 6] degrees (per cell).
//   * One randomly chosen day per ISO week has its product column
//     marked `empty` for a random run of 1-4 consecutive rows (all
//     sessions that day).
//   * Post-pass over the generated set: 5% of value cells have their
//     sign flipped in the encrypted payload and are voided by the
//     designated owner (cell_voids + cell_void_audit, mirroring the
//     server void endpoint). Zero-valued cells are never flipped.
//
// Sessions are real envelope-v2 payloads encrypted to the current
// manager public keys, inserted finalized/complete exactly like
// scripts/seed-mock-data.ts. Insert is ON CONFLICT DO NOTHING keyed on
// (account_uid, hour_slot), so startup reruns are no-ops.
//
// Best-effort at startup: refuses production/non-local databases like
// seed-mock-data, warns and skips (exit 0) when no current manager
// identity exists yet (fresh database — the owner creates the admin
// key in the UI, then the next restart seeds), and logs + exits 1 on
// other failures without blocking `npm run dev` (compose sequences
// with `;`, same contract as mock-auth-sync). Without a designated
// owner row, sign flips are still seeded but void rows are skipped.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { encryptSession } from '../src/readings/session-crypto.ts';
import type { ReadingField, SessionPayload, SessionPayloadRow } from '../src/readings/voiding.ts';

const { Pool } = pg;

export const SEED_ACCOUNT_UID = 'recorder@example.test';
// Payload contract (isSessionPayload): exactly 50 rows. Rows 41-50 are
// not-recorded, matching real recorder payloads and seed-mock-data.
const ROW_COUNT = 50;
const MEASURED_ROWS = 40;
const FREEZER_MAX_ROW = 20;
const HOTTER_CHANCE = 0.1;
const FLIP_CHANCE = 0.05;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Deterministic PRNG (same construction as seed-mock-data). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(label: string): number {
  return createHash('sha256').update(label).digest().readUInt32BE(0);
}

/** Stable UUID derived from a label (idempotent session/audit ids). */
function uuidFromLabel(label: string): string {
  const bytes = createHash('sha256').update(label).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function round1(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded; // normalize -0
}

/** 10% of readings read 20% hotter: warm-side scaling by sign. */
function maybeHotter(value: number, rng: () => number): number {
  if (rng() >= HOTTER_CHANCE) return round1(value);
  return round1(value >= 0 ? value * 1.2 : value * 0.8);
}

export type PlannedVoid = { row: number; field: ReadingField };
export type PlannedSession = { hourSlot: Date; payload: SessionPayload; voids: PlannedVoid[] };

function startOfUtcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** Trailing-month window: [today - 1 calendar month, yesterday] inclusive days. */
export function previousMonthWindow(now: Date): { startDayMs: number; endDayMs: number } {
  const todayMs = startOfUtcDay(now);
  // Same day-of-month last month, clamped to that month's last day (Mar 31 -> Feb 28/29).
  const lastDayOfPrevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
  const day = Math.min(now.getUTCDate(), lastDayOfPrevMonth);
  const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, day);
  return { startDayMs: startMs, endDayMs: todayMs - DAY_MS };
}

function mondayOfUtcDay(dayMs: number): number {
  const dow = new Date(dayMs).getUTCDay(); // 0 Sun .. 6 Sat
  return dayMs - (((dow + 6) % 7) * DAY_MS);
}

type EmptyDayPlan = { startRow: number; length: number };

/** One empty-product day per ISO week touched by the window. */
function planEmptyDays(startDayMs: number, endDayMs: number): Map<number, EmptyDayPlan> {
  const plans = new Map<number, EmptyDayPlan>();
  const seenWeeks = new Set<number>();
  for (let dayMs = startDayMs; dayMs <= endDayMs; dayMs += DAY_MS) {
    const weekMs = mondayOfUtcDay(dayMs);
    if (seenWeeks.has(weekMs)) continue;
    seenWeeks.add(weekMs);
    const weekLabel = new Date(weekMs).toISOString();
    const rng = mulberry32(hashSeed(`empty-week:${weekLabel}`));
    const weekDays: number[] = [];
    for (let offset = 0; offset < 7; offset += 1) {
      const candidate = weekMs + offset * DAY_MS;
      if (candidate >= startDayMs && candidate <= endDayMs) weekDays.push(candidate);
    }
    if (!weekDays.length) continue;
    const chosenDay = weekDays[Math.floor(rng() * weekDays.length)];
    const length = 1 + Math.floor(rng() * 4);
    const startRow = 1 + Math.floor(rng() * (MEASURED_ROWS - length));
    plans.set(chosenDay, { startRow, length });
  }
  return plans;
}

function buildSession(hourSlotMs: number, emptyPlan: EmptyDayPlan | undefined): PlannedSession {
  const hourSlot = new Date(hourSlotMs);
  const hourIso = hourSlot.toISOString();
  const rng = mulberry32(hashSeed(`session:${hourIso}`));
  const recordedAt = (): string => {
    const offsetMs = Math.floor(rng() * 60) * 60_000 + Math.floor(rng() * 60) * 1_000;
    return new Date(hourSlotMs + offsetMs).toISOString();
  };
  const rows: SessionPayloadRow[] = [];
  for (let number = 1; number <= ROW_COUNT; number += 1) {
    if (number > MEASURED_ROWS) {
      rows.push({
        number,
        temp: { state: 'not-recorded', history: [] },
        product: { state: 'not-recorded', history: [] },
      });
      continue;
    }
    const base = number <= FREEZER_MAX_ROW
      ? -28 + rng() * 14
      : -0.5 + rng() * 8.5;
    const temp = maybeHotter(base, rng);
    const at = recordedAt();
    const isEmptyProduct = emptyPlan !== undefined
      && number >= emptyPlan.startRow
      && number < emptyPlan.startRow + emptyPlan.length;
    rows.push({
      number,
      temp: { state: 'value', value: temp, history: [{ state: 'value', value: temp, recordedAt: at }] },
      product: isEmptyProduct
        ? { state: 'empty', history: [{ state: 'empty', recordedAt: at }] }
        : (() => {
            const product = round1(temp + rng() * 6);
            return { state: 'value' as const, value: product, history: [{ state: 'value' as const, value: product, recordedAt: at }] };
          })(),
    });
  }
  // Post-pass: flip the sign of ~5% of value cells; the caller voids them as the owner.
  const voids: PlannedVoid[] = [];
  for (const row of rows) {
    for (const field of ['temp', 'product'] as const) {
      const cell = row[field];
      if (cell.state !== 'value' || typeof cell.value !== 'number' || cell.value === 0) continue;
      if (rng() >= FLIP_CHANCE) continue;
      const flipped = round1(-cell.value);
      cell.value = flipped;
      for (const change of cell.history) {
        if (change.state === 'value') change.value = flipped;
      }
      voids.push({ row: row.number, field });
    }
  }
  return { hourSlot, payload: { version: 1, hourSlot: hourIso, rows }, voids };
}

/** Pure plan for the whole window: deterministic for a given `now` day. */
export function buildPreviousMonthPlan(now: Date): PlannedSession[] {
  const { startDayMs, endDayMs } = previousMonthWindow(now);
  const emptyDays = planEmptyDays(startDayMs, endDayMs);
  const sessions: PlannedSession[] = [];
  for (let dayMs = startDayMs; dayMs <= endDayMs; dayMs += DAY_MS) {
    const dow = new Date(dayMs).getUTCDay();
    const weekend = dow === 0 || dow === 6;
    const firstHour = weekend ? 10 : 7;
    const lastHour = weekend ? 17 : 21; // inclusive hour starts: ..18:00 / ..22:00
    for (let hour = firstHour; hour <= lastHour; hour += 1) {
      sessions.push(buildSession(dayMs + hour * HOUR_MS, emptyDays.get(dayMs)));
    }
  }
  return sessions;
}

function assertLocalDevDatabase(): string {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed previous-month data with NODE_ENV=production.');
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required (see compose.yaml for the local one).');
  let host: string;
  try { host = new URL(connectionString).hostname; } catch { throw new Error('DATABASE_URL is not a valid URL.'); }
  // 'db' is the Compose service name when seeding from inside the app container.
  if (!['localhost', '127.0.0.1', '::1', 'db'].includes(host)) {
    throw new Error(`Refusing to seed against non-localhost database host "${host}". Point DATABASE_URL at a local Postgres.`);
  }
  return connectionString;
}

async function main(): Promise<void> {
  const replace = process.argv.includes('--replace');
  const accountUid = process.env.MOCK_ACCOUNT_UID ?? SEED_ACCOUNT_UID;
  const pool = new Pool({ connectionString: assertLocalDevDatabase() });
  try {
    const managers = await pool.query<{ id: string; public_key_pem: string; key_id: string }>(
      "SELECT id, public_key_pem, key_id FROM manager_identities WHERE status = 'current'",
    ).catch(() => ({ rows: [] as Array<{ id: string; public_key_pem: string; key_id: string }> }));
    if (!managers.rows.length) {
      console.warn('[seed-previous-month] no current manager identity yet; skipping (create the admin key in the UI, then restart to seed)');
      return;
    }
    const recipients = managers.rows.map(row => ({
      managerIdentityId: row.id, publicKeyPem: row.public_key_pem, keyId: row.key_id,
    }));
    const owner = await pool.query<{ firebase_uid: string; email: string }>(
      'SELECT firebase_uid, email FROM app_users WHERE is_owner = TRUE LIMIT 1',
    ).catch(() => ({ rows: [] as Array<{ firebase_uid: string; email: string }> }));
    const ownerRow = owner.rows[0] ?? null;
    if (!ownerRow) {
      console.warn('[seed-previous-month] no designated owner row; sign flips will be seeded without owner voids');
    }

    const now = new Date();
    const { startDayMs, endDayMs } = previousMonthWindow(now);
    const plan = buildPreviousMonthPlan(now);
    // Attributed as the recorder account's own device uploads (stable per account).
    const deviceId = uuidFromLabel(`seed-device:${accountUid}`);

    if (replace) {
      const deleted = await pool.query(
        'DELETE FROM sessions WHERE account_uid = $1 AND hour_slot >= $2 AND hour_slot <= $3',
        [accountUid, new Date(startDayMs).toISOString(), new Date(endDayMs + DAY_MS - 1).toISOString()],
      );
      console.log(`[seed-previous-month] removed ${deleted.rowCount ?? 0} existing session(s) in window (--replace; voids cascade)`);
    }

    // Skip encryption entirely for slots already seeded (the common restart case).
    const existing = await pool.query<{ hour_slot: Date }>(
      'SELECT hour_slot FROM sessions WHERE account_uid = $1 AND hour_slot >= $2 AND hour_slot <= $3',
      [accountUid, new Date(startDayMs).toISOString(), new Date(endDayMs + DAY_MS - 1).toISOString()],
    ).catch(() => ({ rows: [] as Array<{ hour_slot: Date }> }));
    const existingSlots = new Set(existing.rows.map(row => new Date(row.hour_slot).toISOString()));

    let inserted = 0;
    let skipped = 0;
    let voidedCells = 0;
    for (const planned of plan) {
      const finalizedAt = new Date(planned.hourSlot.getTime() + HOUR_MS).toISOString();
      const hourIso = planned.hourSlot.toISOString();
      if (existingSlots.has(hourIso)) { skipped += 1; continue; }
      const sessionId = uuidFromLabel(`seed-previous-month:${accountUid}:${hourIso}`);
      const envelope = await encryptSession(planned.payload, recipients);
      const result = await pool.query(
        `INSERT INTO sessions (
           id, account_uid, device_id, hour_slot, recording_status, sync_status,
           snapshot_version, finalized_at, finalization_reason, sync_completed_at,
           envelope_version, key_wraps, iv, ciphertext, uploaded_at, updated_at
         ) VALUES ($1,$2,$3,$4,'finalized','complete',1,$5,'finish',$5,2,$6,$7,$8,$5,$5)
         ON CONFLICT (account_uid, hour_slot) DO NOTHING`,
        [
          sessionId, accountUid, deviceId, hourIso, finalizedAt,
          JSON.stringify(envelope.wraps), envelope.iv, envelope.ciphertext,
        ],
      );
      if (!result.rowCount) { skipped += 1; continue; }
      inserted += 1;
      if (!ownerRow) continue;
      // Mirror the server void endpoint: audit row + void upsert, attributed to the owner.
      for (const plannedVoid of planned.voids) {
        const auditId = uuidFromLabel(`seed-previous-month-void:${sessionId}:${plannedVoid.row}:${plannedVoid.field}`);
        await pool.query(
          `INSERT INTO cell_void_audit (id, session_id, row_number, field, manager_uid, manager_email, previous_voided, new_voided, changed_at)
           VALUES ($1,$2,$3,$4,$5,$6,FALSE,TRUE,$7) ON CONFLICT (id) DO NOTHING`,
          [auditId, sessionId, plannedVoid.row, plannedVoid.field, ownerRow.firebase_uid, ownerRow.email, finalizedAt],
        );
        await pool.query(
          `INSERT INTO cell_voids (session_id, row_number, field, voided, updated_by, updated_by_email, updated_at)
           VALUES ($1,$2,$3,TRUE,$4,$5,$6)
           ON CONFLICT (session_id, row_number, field)
           DO UPDATE SET voided = TRUE, updated_by = EXCLUDED.updated_by,
             updated_by_email = EXCLUDED.updated_by_email, updated_at = EXCLUDED.updated_at`,
          [sessionId, plannedVoid.row, plannedVoid.field, ownerRow.firebase_uid, ownerRow.email, finalizedAt],
        );
        voidedCells += 1;
      }
    }
    console.log(
      `[seed-previous-month] account=${accountUid} window=${new Date(startDayMs).toISOString().slice(0, 10)}..${new Date(endDayMs).toISOString().slice(0, 10)} `
      + `inserted=${inserted} skipped-existing=${skipped} owner-voided-cells=${voidedCells}`,
    );
  } finally {
    await pool.end();
  }
}

// Run only when invoked directly (compose startup / npm script), not on import by tests.
const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[seed-previous-month] failed (app will still start):', error);
    process.exitCode = 1;
  });
}
