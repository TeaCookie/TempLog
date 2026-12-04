import { app, pool } from './app.js';

const port = Number(process.env.API_PORT ?? 3001);

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`TempLog API listening on http://localhost:${port}`);
});

async function shutdown() {
  server.close();
  await pool.end();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
