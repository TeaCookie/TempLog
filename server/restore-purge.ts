import pg from 'pg';
import { purgeForRestore } from './retention.js';

// Restore-time purge gate (issue #35, spec Section 9.2): run against a
// restored database BEFORE it returns to normal application availability.
// Usage: npm run admin:restore-purge   (DATABASE_URL_UNPOOLED or
// DATABASE_URL must point at the restored branch). Exits nonzero without
// printing a success result when expired or tombstoned sessions remain,
// so an operator cannot mistake an unpurged restore for a ready one.
const { Pool } = pg;
const connectionString = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL environment variable is required');
}
const database = new Pool({ connectionString });
try {
  const result = await purgeForRestore(database);
  console.log(`Restore purge complete: ${JSON.stringify(result)}`);
} finally { await database.end(); }
