import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  closeRuntimeDatabase,
  getRuntimeDatabase,
  verifyDatabaseStartupGuard,
} from './db/databaseConfig.js';
import { backgroundWorker } from './services/jobWorker.js';
import { geminiClient } from './services/geminiService.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function startWorker() {
  const runtimeDb = getRuntimeDatabase();
  const dbCheck = await verifyDatabaseStartupGuard(runtimeDb);
  await geminiClient.initializePersistence(runtimeDb);
  backgroundWorker.setRuntimeDb?.(runtimeDb);
  const role = process.env.WORKER_ROLE || 'all';
  await backgroundWorker.start({ role });
  logEvent('info', 'standalone_worker', 'running', {
    workerId: backgroundWorker.workerId,
    role: backgroundWorker.role,
    driver: dbCheck.driver,
  });
}

startWorker().catch(async (err) => {
  await closeRuntimeDatabase().catch(() => {});
  logEvent('error', 'standalone_worker', 'startup_blocked', { error: err?.message || 'Startup check failed' });
  console.error(err?.message || err);
  process.exit(1);
});

async function shutdown() {
  await backgroundWorker.stop(5000);
  await closeRuntimeDatabase().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
