import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { backgroundWorker } from './services/jobWorker.js';
import { verifyDatabaseStartupGuard } from './db/databaseConfig.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function boot() {
  const dbCheck = await verifyDatabaseStartupGuard();
  backgroundWorker.start({ role: 'scheduler' });
  logEvent('info', 'standalone_scheduler', 'running', {
    workerId: backgroundWorker.workerId,
    driver: dbCheck.driver,
  });
}

boot().catch((err) => {
  logEvent('error', 'standalone_scheduler', 'startup_failed', {
    error: err?.message || 'Startup error',
  });
  process.exit(1);
});

async function shutdown() {
  await backgroundWorker.stop(5000);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
