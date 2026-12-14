// Seven days of mock recorder sessions for local graph/design work.
//
// DEV ONLY: refuses to run against a non-localhost DATABASE_URL or with
// NODE_ENV=production. Create a manager admin key first (sign in as a
// manager and create the key in the UI), then run:
//
//   npx tsx scripts/seed-mock-data.ts            # insert missing hours
//   npx tsx scripts/seed-mock-data.ts --replace  # delete + re-seed the range
//
// Sessions are built as real payloads and encrypted with the current
// manager public keys (envelope v2), so the manager UI decrypts and graphs
// them exactly like real uploads. The recorder account defaults to the
// fake-provider recorder uid; override with MOCK_ACCOUNT_UID.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { encryptSession } from '../src/readings/session-crypto.ts';
import type { SessionPayload } from '../src/readings/voiding.ts';

const { Pool } = pg;

function assertLocalDevDatabase(): string {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed mock data with NODE_ENV=production.');
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required (see compose.yaml for the local one).');
  let host: string;
  try { host = new URL(connectionString).hostname; } catch { throw new Error('DATABASE_URL is not a valid URL.'); }
  // 'db' is the Compose service name when seeding from inside the app container.
  if (!['localhost', '127.0.0.1', '::1', 'db'].includes(host)) {
    throw new Error(`Refusing to seed mock data against non-localhost database host "${host}". Point DATABASE_URL at a local Postgres.`);
  }
  return connectionString;
}

/** Deterministic PRNG so re-seeding with --replace reproduces the same readings. */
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

const ACTIVE_ROWS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function rowProfile(row: number): { tempBase: number; productBase: number; amplitude: number; missingBoost: number } {
  if (row <= 5) return { tempBase: -18 + row * 0.3, productBase: -17, amplitude: 0.8, missingBoost: 0 };
  if (row <= 10) return { tempBase: 2 + (row - 5) * 0.4, productBase: 1.8, amplitude: 1.2, missingBoost: 0 };
  if (row <= 13) return { tempBase: 3.2, productBase: 1.2 + (row - 11) * 0.5, amplitude: 1.0, missingBoost: 0.02 };
  if (row === 14) return { tempBase: 2, productBase: 1.5, amplitude: 1.1, missingBoost: 0 }; // drifts warm across the week
  return { tempBase: 3.5, productBase: 2.2, amplitude: 1.4, missingBoost: 0.35 }; // row 15: intermittent recorder
}

function buildPayload(hourSlotMs: number, dayIndex: number, rand: () => number): SessionPayload {
  const hourUtc = new Date(hourSlotMs).getUTCHours();
  const diurnal = Math.sin(((hourUtc - 6) / 24) * Math.PI * 2);
  const rows = Array.from({ length: 50 }, (_, index) => {
    const number = index + 1;
    if (number > ACTIVE_ROWS) {
      return { number, temp: { state: 'not-recorded' as const, history: [] }, product: { state: 'not-recorded' as const, history: [] } };
    }
    const profile = rowProfile(number);
    const drift = number === 14 ? dayIndex * 0.9 : 0;
    const baseTemp = profile.tempBase + drift + diurnal * profile.amplitude;
    const baseProduct = profile.productBase + drift * 0.7 + diurnal * profile.amplitude * 0.6;
    const recordedAt = (extraMinutes: number) => new Date(
      hourSlotMs + ((number * 2 + extraMinutes) % 55) * 60_000 + Math.floor(rand() * 59_000),
    ).toISOString();
    const makeCell = (base: number, missingP: number, emptyP: number) => {
      if (rand() < missingP) return { state: 'not-recorded' as const, history: [] };
      if (rand() < emptyP) {
        const at = recordedAt(0);
        return { state: 'empty' as const, history: [{ state: 'empty' as const, recordedAt: at }] };
      }
      const value = Math.round((base + (rand() - 0.5) * 1.1) * 10) / 10;
      const at = recordedAt(0);
      const history = rand() < 0.03
        ? [{ state: 'value' as const, value: Math.round((value + 0.7) * 10) / 10, recordedAt: new Date(new Date(at).getTime() - 12 * 60_000).toISOString() },
           { state: 'value' as const, value, recordedAt: at }]
        : [{ state: 'value' as const, value, recordedAt: at }];
      return { state: 'value' as const, value, history };
    };
    return {
      number,
      temp: makeCell(baseTemp, 0.03 + profile.missingBoost, 0),
      product: makeCell(baseProduct, 0.03 + profile.missingBoost, 0.12),
    };
  });
  return { version: 1, hourSlot: new Date(hourSlotMs).toISOString(), rows };
}

async function main(): Promise<void> {
  const connectionString = assertLocalDevDatabase();
  const replace = process.argv.includes('--replace');
  const accountUid = process.env.MOCK_ACCOUNT_UID ?? 'recorder@example.test';
  const pool = new Pool({ connectionString });
  try {
    let managers: Awaited<ReturnType<typeof pool.query<{ id: string; public_key_pem: string; key_id: string }>>>;
    try {
      managers = await pool.query<{ id: string; public_key_pem: string; key_id: string }>(
        "SELECT id, public_key_pem, key_id FROM manager_identities WHERE status = 'current'",
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '28P01') {
        throw new Error('Password authentication failed for the DATABASE_URL user. Either start the Docker database (docker compose up) so port 5432 answers with the templog/templog credentials from compose.yaml, or create that role in your local Postgres: CREATE USER templog WITH PASSWORD \'templog\' SUPERUSER; (ALTER USER templog WITH PASSWORD \'templog\'; if it already exists with another password).');
      }
      if (code === 'ECONNREFUSED') {
        throw new Error('No Postgres is listening at DATABASE_URL. Start one first: docker compose up (Docker), or your local PostgreSQL service, then set DATABASE_URL to match.');
      }
      throw error;
    }
    if (!managers.rows.length) {
      throw new Error('No current manager identity found. Sign in as a manager and create the admin encryption key first, then re-run.');
    }
    const recipients = managers.rows.map(row => ({
      managerIdentityId: row.id, publicKeyPem: row.public_key_pem, keyId: row.key_id,
    }));

    const now = new Date();
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const firstHourMs = todayUtc - 7 * DAY_MS;
    const lastHourMs = todayUtc - HOUR_MS; // yesterday 23:00 UTC: seven full days
    const deviceId = randomUUID();

    if (replace) {
      const deleted = await pool.query(
        'DELETE FROM sessions WHERE account_uid = $1 AND hour_slot >= $2 AND hour_slot <= $3',
        [accountUid, new Date(firstHourMs).toISOString(), new Date(lastHourMs).toISOString()],
      );
      console.log(`Removed ${deleted.rowCount ?? 0} existing mock session(s) in range.`);
    }

    let inserted = 0;
    let skipped = 0;
    for (let hourMs = firstHourMs; hourMs <= lastHourMs; hourMs += HOUR_MS) {
      const dayIndex = Math.floor((hourMs - firstHourMs) / DAY_MS);
      const hourOfWeek = Math.floor((hourMs - firstHourMs) / HOUR_MS);
      // A few whole hours missing, like shifts nobody recorded.
      if (hourOfWeek === 30 || hourOfWeek === 31 || hourOfWeek === 119) { skipped += 1; continue; }
      const rand = mulberry32(0xC0FFEE + hourOfWeek * 7919);
      const payload = buildPayload(hourMs, dayIndex, rand);
      const envelope = await encryptSession(payload, recipients);
      const result = await pool.query(
        `INSERT INTO sessions (
           id, account_uid, device_id, hour_slot, recording_status, sync_status,
           snapshot_version, finalized_at, finalization_reason, sync_completed_at,
           envelope_version, key_wraps, iv, ciphertext, uploaded_at, updated_at
         ) VALUES ($1,$2,$3,$4,'finalized','complete',1,$5,'finish',$5,2,$6,$7,$8,$5,$5)
         ON CONFLICT (account_uid, hour_slot) DO NOTHING`,
        [
          randomUUID(), accountUid, deviceId, new Date(hourMs).toISOString(),
          new Date(hourMs + HOUR_MS).toISOString(),
          JSON.stringify(envelope.wraps), envelope.iv, envelope.ciphertext,
        ],
      );
      if (result.rowCount) inserted += 1; else skipped += 1;
    }
    console.log(`Mock data ready for ${accountUid}: ${inserted} session(s) inserted, ${skipped} skipped (missing hours or already present).`);
    console.log('Open the manager Sessions page, load sessions, and use the History graph 7-day preset.');
  } finally {
    await pool.end();
  }
}

await main();
