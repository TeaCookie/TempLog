import express from 'express';
import pg from 'pg';
import { createPushRouter } from './push/router.js';

const { Pool } = pg;
const port = Number(process.env.API_PORT ?? 3001);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const app = express();

app.use(express.json());
app.use('/api/push', createPushRouter(pool));

app.get('/api/health', async (_request, response) => {
  try {
    await pool.query('SELECT 1');
    response.json({ status: 'ok', database: 'Postgres' });
  } catch {
    response.status(503).json({ status: 'unavailable', database: 'Postgres' });
  }
});

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`TempLog API listening on http://localhost:${port}`);
});

async function shutdown() {
  server.close();
  await pool.end();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
