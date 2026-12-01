import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { backgroundWorker } from './services/jobWorker.js';
import { logEvent } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

backgroundWorker.start();
logEvent('info', 'standalone_worker', 'running', { workerId: backgroundWorker.workerId });

async function shutdown() {
  await backgroundWorker.stop(5000);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
