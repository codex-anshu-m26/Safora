import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { backgroundWorker } from './services/jobWorker.js';
import { geminiClient } from './services/geminiService.js';
import {
  closeRuntimeDatabase,
  getRuntimeDatabase,
  verifyDatabaseStartupGuard,
} from './db/databaseConfig.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function boot() {
  const runtimeDb = getRuntimeDatabase();
  const dbCheck = await verifyDatabaseStartupGuard(runtimeDb);
  await geminiClient.initializePersistence(runtimeDb);
  backgroundWorker.setRuntimeDb?.(runtimeDb);
  await backgroundWorker.start({ role: 'scheduler' });
  logEvent('info', 'standalone_scheduler', 'running', {
    workerId: backgroundWorker.workerId,
    driver: dbCheck.driver,
  });
}

boot().catch(async (err) => {
  await closeRuntimeDatabase().catch(() => {});
  logEvent('error', 'standalone_scheduler', 'startup_failed', {
    error: err?.message || 'Startup error',
  });
  process.exit(1);
});

async function shutdown() {
  await backgroundWorker.stop(5000);
  await closeRuntimeDatabase().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
