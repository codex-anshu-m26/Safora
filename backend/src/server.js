import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import { backgroundWorker } from './services/jobWorker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PORT = Number(process.env.PORT || 3001);
const app = createApp();
const runEmbeddedWorker = process.env.RUN_EMBEDDED_WORKER !== 'false';

if (runEmbeddedWorker) {
  backgroundWorker.start();
}

const server = app.listen(PORT, () => {
  console.log(`SAFORA backend listening on port ${PORT}`);
});

async function shutdown() {
  if (runEmbeddedWorker) {
    await backgroundWorker.stop(5000);
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
