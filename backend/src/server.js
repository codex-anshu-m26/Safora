import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import { verifyDatabaseStartupGuard } from './db/databaseConfig.js';
import { backgroundWorker } from './services/jobWorker.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PORT = Number(process.env.PORT || 3001);
const runEmbeddedWorker = process.env.RUN_EMBEDDED_WORKER !== 'false';
let server = null;

async function startServer() {
  const dbCheck = await verifyDatabaseStartupGuard();
  const app = createApp();
  if (runEmbeddedWorker) {
    backgroundWorker.start({ role: process.env.WORKER_ROLE || 'all' });
  }
  server = app.listen(PORT, () => {
    console.log(`SAFORA backend listening on port ${PORT} (driver=${dbCheck.driver})`);
  });
}

startServer().catch((err) => {
  logEvent('error', 'server', 'startup_blocked', { error: err?.message || 'Startup check failed' });
  console.error(err?.message || err);
  process.exit(1);
});

async function shutdown() {
  if (runEmbeddedWorker) {
    await backgroundWorker.stop(5000);
  }
  if (server) {
    server.close(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
