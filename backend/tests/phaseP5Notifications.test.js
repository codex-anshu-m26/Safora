import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { IngestionService } from '../src/services/ingestionService.js';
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
        this.headers[k] = v;
      },
      getHeader(k) {
        return this.headers[k];
      },
      removeHeader() {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      send(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
        return this;
      },
      end(payload) {
        if (!finished) {
          finished = true;
          resolve({ status: this.statusCode, body: payload });
        }
      },
    };
    app(req, res, (err) => {
      if (err) reject(err);
      else if (!finished) resolve({ status: 404, body: { error: 'Not found' } });
    });
  });
}

function createP5Wiring(db) {
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db, { emailRetryDelayMs: 0 });
  const ingestion = new IngestionService(db, auth, notifier);
  const executor = new ResponseExecutor(db, auth, notifier);
  const maintenance = new DbMaintenanceService(db);
  const gemini = new GeminiClientManager({ db: null });
  const worker = new BackgroundJobWorker({
    db,
    executor,
    notifier,
    auth,
    ingestion,
    maintenance,
    gemini,
    workerId: 'p5-test-worker',
  });
  worker.stopping = true;
  const app = createApp({
    db,
    analyzeRateLimitMax: 200,
    pairRateLimitMax: 50,
    automationDeps: { db, runtimeDb: db, auth, notifier, ingestion, executor, worker, maintenance },
  });
  return { app, db, auth, notifier, ingestion, executor, maintenance, worker };
}

test('Phase P5: Notification delivery history, failure tracking, permission guards, and manual retry', async () => {
  const prevEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_TO: process.env.EMAIL_TO,
    EMAIL_WEBHOOK_URL: process.env.EMAIL_WEBHOOK_URL,
  };
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_TO;
  delete process.env.EMAIL_WEBHOOK_URL;

  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const { app, notifier, auth } = createP5Wiring(db);

  try {
    const wsA = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'P5 Notif A' } })).body;
    const wsB = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'P5 Notif B' } })).body;
    const headersA = { authorization: `Bearer ${wsA.workspaceToken}` };
    const headersB = { authorization: `Bearer ${wsB.workspaceToken}` };

    // Unconfigured test-email returns honest 400
    const unconfRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/notifications/test-email',
      headers: headersA,
    });
    assert.equal(unconfRes.status, 400);
    assert.equal(unconfRes.body.configured, false);

    // Configure mocked Resend env -> trigger 2 failures to move delivery to 'failed' -> verify history
    process.env.RESEND_API_KEY = 're_test_mock';
    process.env.EMAIL_FROM = 'safora@example.com';
    process.env.EMAIL_TO = 'user@example.com';

    await auth.updateRetention(wsA.workspace.id, 30);
    await db.run(`UPDATE automation_settings SET email_notifications_enabled = 1 WHERE user_id = ?`, [
      wsA.workspace.id,
    ]);

    const created = await notifier.createNotification(wsA.workspace.id, {
      type: 'high_priority_threat',
      severity: 'high',
      title: 'P5 Threat Alert',
      message: 'Urgent phishing attempt blocked',
      dedupKey: 'p5-threat-1',
    });
    assert.equal(created.created, true);

    // Exhaust retries (default max_attempts = 3)
    const failingFetch = async () => ({ ok: false, status: 503, async text() { return 'Unavailable'; } });
    await notifier.processPendingDeliveries({ fetchFn: failingFetch });
    await notifier.processPendingDeliveries({ fetchFn: failingFetch });
    await notifier.processPendingDeliveries({ fetchFn: failingFetch });

    const listRes = await invokeApp(app, { method: 'GET', url: '/api/notifications', headers: headersA });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.deliverySummary.failed, 1);
    assert.ok(Array.isArray(listRes.body.deliveries));
    const failedDeliv = listRes.body.deliveries.find((d) => d.channel === 'email' && d.status === 'failed');
    const inAppDeliv = listRes.body.deliveries.find((d) => d.channel === 'in_app');
    assert.ok(failedDeliv);
    assert.ok(inAppDeliv);
    assert.match(failedDeliv.lastError, /503/);

    // Permission checks: cross-workspace retry -> 404; non-email in_app retry -> 400
    const crossRetry = await invokeApp(app, {
      method: 'POST',
      url: `/api/notifications/deliveries/${failedDeliv.id}/retry`,
      headers: headersB,
    });
    assert.equal(crossRetry.status, 404);

    const inAppRetry = await invokeApp(app, {
      method: 'POST',
      url: `/api/notifications/deliveries/${inAppDeliv.id}/retry`,
      headers: headersA,
    });
    assert.equal(inAppRetry.status, 400);

    // Successful manual retry via Resend mock
    const successRetry = await notifier.retryDelivery(wsA.workspace.id, failedDeliv.id, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { id: 'resend_retry_123' };
        },
      }),
    });
    assert.equal(successRetry.ok, true);
    assert.equal(successRetry.delivery.status, 'delivered');

    // Mocked webhook provider verification + idempotency key header
    let webhookHitCount = 0;
    let idempHeader = null;
    delete process.env.RESEND_API_KEY;
    process.env.EMAIL_WEBHOOK_URL = 'https://hooks.safora.example/test';

    const mockWebhookFetch = async (_url, init) => {
      webhookHitCount++;
      idempHeader = init.headers['X-Safora-Idempotency-Key'];
      return {
        ok: true,
        status: 200,
        async text() {
          return 'ok';
        },
      };
    };

    const testEmailOk = await notifier.sendTestEmail(wsA.workspace.id, { fetchFn: mockWebhookFetch });
    assert.equal(testEmailOk.ok, true);
    assert.equal(testEmailOk.provider, 'webhook');
    assert.equal(webhookHitCount, 1);
    assert.ok(String(idempHeader).startsWith('safora-'));

    // HTTP route safe error reporting + audit logging when webhook fails in offline environment
    const httpRouteFail = await invokeApp(app, {
      method: 'POST',
      url: '/api/notifications/test-email',
      headers: headersA,
    });
    assert.equal(httpRouteFail.status, 502);
    assert.equal(httpRouteFail.body.ok, false);
    assert.equal(httpRouteFail.body.emailStatus, 'failed');

    const failedList = await invokeApp(app, { method: 'GET', url: '/api/notifications', headers: headersA });
    const latestFailed = failedList.body.deliveries.find(
      (d) => d.notificationId === httpRouteFail.body.notificationId && d.channel === 'email'
    );
    assert.ok(latestFailed);
    assert.equal(latestFailed.status, 'failed');

    const retryRouteRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/notifications/deliveries/${latestFailed.id}/retry`,
      headers: headersA,
    });
    assert.equal(retryRouteRes.status, 502);
    assert.equal(retryRouteRes.body.ok, false);

    const audits = await auth.listAuditLogs(wsA.workspace.id, 10);
    assert.ok(audits.some((a) => a.action === 'email_delivery_retried' && a.target_id === latestFailed.id));
  } finally {
    await db.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Phase P5: Webhook authentication, duplicate event rejection, timeout error handling & source health status', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  const { app, ingestion, worker } = createP5Wiring(db);

  try {
    const ws = (await invokeApp(app, { method: 'POST', url: '/api/auth/workspace', body: { label: 'P5 Webhook WS' } })).body;
    const headers = { authorization: `Bearer ${ws.workspaceToken}` };

    // Connect webhook source -> secret returned once
    const conn = await invokeApp(app, {
      method: 'POST',
      url: '/api/integrations',
      headers,
      body: { sourceType: 'webhook_feed', label: 'SIEM Webhook' },
    });
    assert.equal(conn.status, 201);
    const sourceId = conn.body.source.id;
    const secret = conn.body.webhookSecret;
    assert.ok(secret);

    // Invalid secret -> 401
    const badAuth = await invokeApp(app, {
      method: 'POST',
      url: `/api/events/webhook/${sourceId}`,
      headers: { 'x-webhook-secret': 'wrong-secret' },
      body: { eventType: 'text', content: 'Urgent verify OTP 123456', demoMode: true },
    });
    assert.equal(badAuth.status, 401);

    // Valid webhook ingestion -> 202 queued; duplicate -> 200 duplicate: true
    const okHook = await invokeApp(app, {
      method: 'POST',
      url: `/api/events/webhook/${sourceId}`,
      headers: { 'x-webhook-secret': secret },
      body: { eventType: 'text', content: 'Pay ₹900 upfront OTP 654321 immediately', demoMode: true },
    });
    assert.equal(okHook.status, 202);

    const dupHook = await invokeApp(app, {
      method: 'POST',
      url: `/api/events/webhook/${sourceId}`,
      headers: { 'x-webhook-secret': secret },
      body: { eventType: 'text', content: 'Pay ₹900 upfront OTP 654321 immediately', demoMode: true },
    });
    assert.equal(dupHook.status, 200);
    assert.equal(dupHook.body.duplicate, true);

    // SSRF rejection on external API integration config
    const ssrfRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/integrations',
      headers,
      body: {
        sourceType: 'api_integration',
        label: 'Internal Metadata Feed',
        config: { targetUrl: 'http://169.254.169.254/latest/meta-data/' },
      },
    });
    assert.equal(ssrfRes.status, 400);

    // Failure health tracking escalates after threshold
    await ingestion.recordSourceSyncFailure(ws.workspace.id, sourceId, 'HTTP timeout after 8000ms');
    await ingestion.recordSourceSyncFailure(ws.workspace.id, sourceId, 'HTTP timeout after 8000ms');
    await ingestion.recordSourceSyncFailure(ws.workspace.id, sourceId, 'HTTP timeout after 8000ms');

    const sourcesAfter = await invokeApp(app, { method: 'GET', url: '/api/integrations', headers });
    const src = sourcesAfter.body.sources.find((s) => s.id === sourceId);
    assert.equal(src.consecutiveFailures, 3);
    assert.match(src.lastError, /timeout/i);

    await worker.stop(50);
  } finally {
    await db.close();
  }
});
