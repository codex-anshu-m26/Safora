import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { IngestionService, validateSafeExternalUrl } from '../src/services/ingestionService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { ResponseExecutor } from '../src/services/responseExecutor.js';
import { DbMaintenanceService } from '../src/services/dbMaintenance.js';
import { GeminiClientManager } from '../src/services/geminiService.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';

function invokeApp(app, { method, url, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req = {
      method,
      url,
      originalUrl: url,
      headers: normalizedHeaders,
      body,
      query: {},
      params: {},
      ip: '127.0.0.1',
      get(name) {
        return this.headers[String(name).toLowerCase()];
      },
      on() {
        return this;
      },
    };
    let finished = false;
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) {
        this.headers[k.toLowerCase()] = v;
      },
      getHeader(k) {
        return this.headers[k.toLowerCase()];
      },
      removeHeader(k) {
        delete this.headers[k.toLowerCase()];
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, headers: this.headers, body: payload });
        }
        return this;
      },
      send(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, headers: this.headers, body: payload });
        }
        return this;
      },
      end(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, headers: this.headers, body: payload });
        }
      },
    };
    app(req, res, (err) => {
      if (err) reject(err);
      else if (!finished) resolve({ status: 404, headers: res.headers, body: { error: 'Not found' } });
    });
  });
}

function createP6App(db, rateOpts = {}) {
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const gemini = new GeminiClientManager({ db: null });
  const worker = new BackgroundJobWorker({ db, executor, notifier, auth, ingestion, maintenance, gemini });
  worker.stopping = true;
  const app = createApp({
    db,
    analyzeRateLimitMax: rateOpts.analyzeRateLimitMax || 3,
    pairRateLimitMax: rateOpts.pairRateLimitMax || 2,
    automationDeps: { db, runtimeDb: db, auth, notifier, ingestion, executor, worker, maintenance },
  });
  return { app, worker };
}

test('Phase P6 Security: Auth, Rate Limiting, Security Headers, SSRF, Input Validation & Secret Redaction', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const { app, worker } = createP6App(db, { analyzeRateLimitMax: 3, pairRateLimitMax: 2 });

  try {
    // 1. Security headers via Helmet + Zero secret leakage in /api/health & /api/worker/health
    const healthRes = await invokeApp(app, { method: 'GET', url: '/api/health' });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
    const healthBody = JSON.stringify(healthRes.body);
    assert.ok(!healthBody.includes('AIzaSy'));
    assert.ok(!healthBody.includes('postgresql://'));

    const workerHealthRes = await invokeApp(app, { method: 'GET', url: '/api/worker/health' });
    assert.equal(workerHealthRes.status, 200);
    const workerText = JSON.stringify(workerHealthRes.body);
    assert.ok(!workerText.includes('postgresql://'));

    // 2. Auth enforcement on protected endpoints
    for (const protectedPath of [
      '/api/auth/me',
      '/api/events',
      '/api/integrations',
      '/api/investigations',
      '/api/automation/overview',
      '/api/automation/approvals',
      '/api/notifications',
      '/api/audit',
    ]) {
      const unauth = await invokeApp(app, { method: 'GET', url: protectedPath });
      assert.equal(unauth.status, 401, `Expected 401 on unauthenticated ${protectedPath}`);
    }

    // 3. SSRF blocking coverage
    for (const unsafeUrl of [
      'http://localhost:3001/api/health',
      'http://127.0.0.1:8080/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://172.16.0.1/internal',
      'http://[::1]:8080/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://admin:secret@example.com/hook',
    ]) {
      assert.equal(validateSafeExternalUrl(unsafeUrl).valid, false, `Expected SSRF block on ${unsafeUrl}`);
    }

    // 4. Rate-limiting enforcement (pairRateLimitMax: 2)
    const p1 = await invokeApp(app, {
      method: 'POST',
      url: '/api/devices/pair',
      body: { deviceLabel: 'Phone 1' },
    });
    const p2 = await invokeApp(app, {
      method: 'POST',
      url: '/api/devices/pair',
      body: { deviceLabel: 'Phone 2' },
    });
    const p3 = await invokeApp(app, {
      method: 'POST',
      url: '/api/devices/pair',
      body: { deviceLabel: 'Phone 3' },
    });
    assert.equal(p1.status, 201);
    assert.equal(p2.status, 201);
    assert.equal(p3.status, 429);

    // 5. Analyze validation rejects short (<5) and oversized (>4000) inputs, then triggers rate limit (429)
    const ws = (
      await invokeApp(app, {
        method: 'POST',
        url: '/api/auth/workspace',
        body: { label: 'P6 Security WS' },
      })
    ).body;

    const shortRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/analyze',
      body: { message: 'hi', demoMode: true },
    });
    assert.equal(shortRes.status, 400);

    const longRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/events/ingest',
      headers: { authorization: `Bearer ${ws.workspaceToken}` },
      body: { eventType: 'text', content: 'X'.repeat(4005), demoMode: true },
    });
    assert.equal(longRes.status, 400);

    const a429 = await invokeApp(app, {
      method: 'POST',
      url: '/api/analyze',
      body: { message: 'Normal benign class message today.', demoMode: true },
    });
    assert.equal(a429.status, 429);

    await worker.stop(50);
  } finally {
    await db.close();
  }
});
