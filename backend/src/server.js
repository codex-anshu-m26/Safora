import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import {
  closeRuntimeDatabase,
  getRuntimeDatabase,
  verifyDatabaseStartupGuard,
} from './db/databaseConfig.js';
import { backgroundWorker } from './services/jobWorker.js';
import { geminiClient } from './services/geminiService.js';
import { orchestrator } from './orchestrator/orchestrator.js';
import { deviceSyncService } from './services/deviceSyncService.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PORT = Number(process.env.PORT || 3001);
const runEmbeddedWorker = process.env.RUN_EMBEDDED_WORKER !== 'false';
let server = null;
let runtimeDb = null;

async function startServer() {
  runtimeDb = getRuntimeDatabase();
  const dbCheck = await verifyDatabaseStartupGuard(runtimeDb);
  await geminiClient.initializePersistence(runtimeDb);
  orchestrator.setRuntimeDb?.(runtimeDb);
  deviceSyncService.setRuntimeDb?.(runtimeDb);
  await orchestrator.recoverInterruptedScans?.({ staleMs: 60000 }).catch(() => {});
  backgroundWorker.setRuntimeDb?.(runtimeDb);
  const app = createApp({ db: runtimeDb, orchestrator, syncService: deviceSyncService });
  if (runEmbeddedWorker) {
    await backgroundWorker.start({ role: process.env.WORKER_ROLE || 'all' });
  }
  server = app.listen(PORT, () => {
    console.log(`SAFORA backend listening on port ${PORT} (driver=${dbCheck.driver})`);
  });
}

startServer().catch(async (err) => {
  await closeRuntimeDatabase().catch(() => {});
  logEvent('error', 'server', 'startup_blocked', { error: err?.message || 'Startup check failed' });
  console.error(err?.message || err);
  process.exit(1);
});

async function shutdown() {
  if (runEmbeddedWorker) {
    await backgroundWorker.stop(5000);
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeRuntimeDatabase().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
