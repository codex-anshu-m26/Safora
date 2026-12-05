import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const chromeCandidates = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const detectedExecutable = chromeCandidates.find((p) => fs.existsSync(p));
const artifactDir =
  process.env.PLAYWRIGHT_ARTIFACT_DIR ||
  path.resolve(__dirname, 'test-results');
const e2eDbPath =
  process.env.SAFORA_DB_PATH ||
  path.join(os.tmpdir(), `safora-playwright-${process.pid}.db`);

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:4173';
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(baseURL);

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  outputDir: path.join(artifactDir, 'playwright-artifacts'),
  reporter: [
    ['list'],
    ['json', { outputFile: path.join(artifactDir, 'playwright-results.json') }],
  ],
  ...(isLocalTarget && process.env.PLAYWRIGHT_NO_WEBSERVER !== 'true'
    ? {
        webServer: [
          {
            command: `node "${path.join(repoRoot, 'backend', 'src', 'server.js')}"`,
            url: 'http://127.0.0.1:3001/api/health',
            reuseExistingServer: false,
            timeout: 30_000,
            env: {
              ...process.env,
              PORT: '3001',
              DB_DRIVER: 'sqlite',
              DATABASE_URL: '',
              CORS_ORIGIN: 'http://127.0.0.1:4173,http://localhost:4173,http://localhost:5173',
              SAFORA_DB_PATH: e2eDbPath,
            },
          },
          {
            command: 'npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
            cwd: __dirname,
            url: 'http://127.0.0.1:4173/',
            reuseExistingServer: false,
            timeout: 30_000,
          },
        ],
      }
    : {}),
  use: {
    baseURL,
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'off',
    launchOptions: detectedExecutable ? { executablePath: detectedExecutable } : {},
  },
  projects: [
    {
      name: 'desktop-chrome',
      use: { viewport: { width: 1280, height: 800 } },
    },
    {
      name: 'mobile-chrome',
      use: { viewport: { width: 390, height: 844 } },
    },
  ],
});
