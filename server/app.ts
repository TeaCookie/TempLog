import express from 'express';
import pg from 'pg';
import { createPushRouter } from './push/router.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const app = express();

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
