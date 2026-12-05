import express from 'express';
import pg from 'pg';
import { createPushRouter } from './push/router.js';
import { createReadingsRouter } from './readings/router.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let fixedTime: Date | undefined;
const clock = {
  now() {
    return new Date(fixedTime ?? Date.now());
  },
  set(value: string) {
    fixedTime = new Date(value);
  },
};

export const app = express();

app.use(express.json());
app.use('/api/push', createPushRouter(pool));
app.use('/api/readings', createReadingsRouter(pool));

app.get('/api/health', async (_request, response) => {
  try {
    await pool.query('SELECT 1');
    response.json({ status: 'ok', database: 'Postgres', currentTime: clock.now().toISOString() });
  } catch {
    response.status(503).json({ status: 'unavailable', database: 'Postgres' });
  }
});

if (process.env.NODE_ENV === 'test') {
  app.put('/api/test/clock', (request, response) => {
    const value = request.body?.currentTime;
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
      response.status(400).json({ error: 'currentTime must be a valid date string' });
      return;
    }

    clock.set(value);
    response.json({ currentTime: clock.now().toISOString() });
  });
}
