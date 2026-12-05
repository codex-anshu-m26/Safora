import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/database.js';
import { getEmailProviderInfo, NotificationService } from '../src/services/notificationService.js';
import { IngestionService } from '../src/services/ingestionService.js';
import { BackgroundJobWorker } from '../src/services/jobWorker.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';
import { createAutomationRouter } from '../src/routes/automationRoutes.js';

function withEnv(vars, fn) {
  const snapshot = {};
  for (const [k, v] of Object.entries(vars)) {
    snapshot[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, prev] of Object.entries(snapshot)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    });
}

function invokeRouter(router, { method, url, headers = {}, body = {} }) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      originalUrl: url,
      headers,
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
    const res = {
      statusCode: 200,
      headersSent: false,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        this.headersSent = true;
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      send(payload) {
        this.body = payload;
        this.headersSent = true;
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      setHeader() {},
    };
    router(req, res, (err) => {
      if (err) reject(err);
      else resolve({ status: 404, body: { error: 'Not found' } });
    });
  });
}

test('NotificationService delivers via Resend API with idempotency key and prevents duplicate sends', async () => {
  const db = createDatabase(':memory:');
  const auth = new WorkspaceAuthService(db);
  const { workspace } = await auth.createWorkspace({ label: 'Resend Tester' });

  const notifier = new NotificationService(db);
  db.prepare(`UPDATE automation_settings SET email_notifications_enabled = 1 WHERE user_id = ?`).run(
    workspace.id
  );

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 'resend_msg_123' };
      },
      async text() {
        return '{"id":"resend_msg_123"}';
      },
    };
  };

  await withEnv(
    {
      RESEND_API_KEY: 're_test_secret_123',
      EMAIL_FROM: 'security@safora.local',
      EMAIL_TO: 'ops@example.com',
      SMTP_HOST: null,
      EMAIL_WEBHOOK_URL: null,
    },
    async () => {
      const info = getEmailProviderInfo();
      assert.equal(info.provider, 'resend');
      assert.equal(info.configured, true);
      assert.equal(JSON.stringify(info).includes('re_test_secret_123'), false);

      const alert1 = await notifier.createNotification(
        workspace.id,
        {
          type: 'high_priority_threat',
          title: 'High Risk Phishing Blocked',
          message: 'Blocked credential harvesting URL.',
          severity: 'high',
          dedupKey: 'dedupe-phish-1',
        },
        { fetchFn: fakeFetch }
      );
      assert.equal(alert1.created, true);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, 'https://api.resend.com/emails');
      assert.match(fetchCalls[0].init.headers['Idempotency-Key'], /^safora-/);

      // Duplicate dedupKey must NOT dispatch a second notification or email
      const alert2 = await notifier.createNotification(
        workspace.id,
        {
          type: 'high_priority_threat',
          title: 'High Risk Phishing Blocked',
          message: 'Blocked credential harvesting URL.',
          severity: 'high',
          dedupKey: 'dedupe-phish-1',
        },
        { fetchFn: fakeFetch }
      );
      assert.equal(alert2.created, false);
      assert.equal(alert2.skippedReason, 'duplicate_prevented');
      assert.equal(fetchCalls.length, 1);

      // Re-processing pending deliveries never sends duplicate email once delivered
      const secondRun = await notifier.processPendingDeliveries({ fetchFn: fakeFetch });
      assert.equal(secondRun, 0);
      assert.equal(fetchCalls.length, 1);
    }
  );
  db.close();
});

test('NotificationService delivers via SMTP transport when configured and sendTestEmail rejects unconfigured cleanly', async () => {
  const db = createDatabase(':memory:');
  const auth = new WorkspaceAuthService(db);
  const { workspace, workspaceToken } = await auth.createWorkspace({ label: 'SMTP Tester' });
  const notifier = new NotificationService(db);
  const router = createAutomationRouter({ db, auth, notifier });

  // Unconfigured error returns structured safe failure & 400 from API route
  await withEnv(
    {
      RESEND_API_KEY: null,
      SMTP_HOST: null,
      EMAIL_WEBHOOK_URL: null,
      EMAIL_TO: null,
    },
    async () => {
      const noProvider = await notifier.sendTestEmail(workspace.id);
      assert.equal(noProvider.ok, false);
      assert.match(noProvider.error, /Email provider is not configured/);

      const resp = await invokeRouter(router, {
        method: 'POST',
        url: '/notifications/test-email',
        headers: { authorization: `Bearer ${workspaceToken}` },
      });
      assert.equal(resp.status, 400);
      assert.equal(resp.body.provider, 'none');
      assert.match(resp.body.error, /Email provider is not configured/);
    }
  );

  // Configured SMTP mock transport test
  const sentMails = [];
  const fakeSmtpTransport = {
    async sendMail(msg) {
      sentMails.push(msg);
      return { messageId: '<smtp-test-1@safora.local>' };
    },
  };

  await withEnv(
    {
      RESEND_API_KEY: null,
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
      SMTP_USER: 'mailer',
      SMTP_PASS: 'super-secret-pass',
      EMAIL_FROM: 'security@safora.local',
      EMAIL_TO: 'security@example.com',
    },
    async () => {
      const res = await notifier.sendTestEmail(workspace.id, { smtpTransport: fakeSmtpTransport });
      assert.equal(res.ok, true);
      assert.equal(res.provider, 'smtp');
      assert.equal(sentMails.length, 1);
      assert.match(sentMails[0].subject, /SAFORA Test Email Verification/);
      assert.equal(JSON.stringify(res).includes('super-secret-pass'), false);
    }
  );

  db.close();
});

test('BackgroundJobWorker enforces role separation and distributed scheduler_locks across competing workers', async () => {
  const db = createDatabase(':memory:');
  const auth = new WorkspaceAuthService(db);
  const notifier = new NotificationService(db);
  const ingestion = new IngestionService(db, auth, notifier);
  const { workspace } = await auth.createWorkspace({ label: 'Scheduler Lock WS' });

  db.prepare(
    `UPDATE automation_settings SET monitoring_enabled = 1, schedule_interval_sec = 30 WHERE user_id = ?`
  ).run(workspace.id);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO connected_sources (id, user_id, source_type, label, status, permissions_json, config_json, created_at, updated_at)
     VALUES ('src-lock', ?, 'url_watcher', 'Watcher', 'connected', '["read","analyze"]', '{"targetUrl":"https://example.org/check"}', ?, ?)`
  ).run(workspace.id, now, now);

  const workerA = new BackgroundJobWorker({
    db,
    ingestion,
    workerId: 'worker-alpha',
    schedulerLockTtlMs: 30000,
  });
  const workerB = new BackgroundJobWorker({
    db,
    ingestion,
    workerId: 'worker-beta',
    schedulerLockTtlMs: 30000,
  });

  // Role isolation check
  await workerA.start({ role: 'worker' });
  const healthA = await workerA.getWorkerHealth();
  assert.equal(healthA.role, 'worker');
  assert.equal(healthA.pollRunning, true);
  assert.equal(healthA.schedulerRunning, false);
  await workerA.stop(50);

  await workerB.start({ role: 'scheduler' });
  const healthB = await workerB.getWorkerHealth();
  assert.equal(healthB.role, 'scheduler');
  assert.equal(healthB.pollRunning, false);
  assert.equal(healthB.schedulerRunning, true);
  await workerB.stop(50);

  // Competing workers on monitoring tick: only one holds scheduler_locks and enqueues job
  const countA = await workerA.runScheduledMonitoringTick();
  const countB = await workerB.runScheduledMonitoringTick();
  assert.equal(countA, 1);
  assert.equal(countB, 0);

  const jobs = db.prepare(`SELECT COUNT(*) AS cnt FROM background_jobs WHERE user_id = ?`).get(workspace.id);
  assert.equal(jobs.cnt, 1);

  // Expire lock manually and verify workerB takes over cleanly
  db.prepare(`UPDATE scheduler_locks SET expires_at = ?`).run('2020-01-01T00:00:00.000Z');
  assert.equal(await workerB.tryAcquireSchedulerLock(), true);
  db.close();
});
