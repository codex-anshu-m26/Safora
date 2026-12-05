import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Socket } from 'node:net';
import { createApp } from '../src/app.js';
import { SqliteDatabase } from '../src/db/sqliteAdapter.js';
import { PostgresDatabase } from '../src/db/postgresAdapter.js';
import { DeviceSyncService } from '../src/services/deviceSyncService.js';
import { AnalysisOrchestrator } from '../src/orchestrator/orchestrator.js';
import { WorkspaceAuthService } from '../src/services/workspaceAuthService.js';

const SENSITIVE_SAMPLE =
  'URGENT! Your OTP is 778899. Pay ₹1,500 fee or call 9876543210 or email trap@example.com immediately.';

function invokeApp(app, { method = 'GET', url = '/', body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const rawBody = body ? JSON.stringify(body) : '';
    const socket = new Socket();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(rawBody)),
      ...headers,
    };
    if (rawBody) req.push(rawBody);
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        text,
        json: () => JSON.parse(text),
      });
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

test('SQLite persistence: hashed secrets, token expiry, restart recovery for devices, synced scans & interactive scans', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safora-persist-sqlite-'));
  const dbPath = path.join(dir, 'persist.db');

  let deviceToken = null;
  let companionToken = null;
  let deviceId = null;
  let scanId = null;
  let scanAccessToken = null;
  let interruptedScanId = null;
  let interruptedAccessToken = null;
  let workspaceToken = null;
  let workspaceId = null;

  // --- Process 1 ---
  const db1 = new SqliteDatabase({ dbPath });
  try {
    const auth1 = new WorkspaceAuthService(db1);
    const wsCreated = await auth1.createWorkspace({ label: 'Persist WS' });
    workspaceId = wsCreated.workspace.id;
    workspaceToken = wsCreated.workspaceToken;

    const sync1 = new DeviceSyncService({ db: db1 });
    const orch1 = new AnalysisOrchestrator({ db: db1 });
    const app1 = createApp({
      db: db1,
      syncService: sync1,
      orchestrator: orch1,
      pairRateLimitMax: 20,
      analyzeRateLimitMax: 50,
    });

    const pairRes = await invokeApp(app1, {
      method: 'POST',
      url: '/api/devices/pair',
      headers: { authorization: `Bearer ${workspaceToken}` },
      body: { deviceLabel: 'Workstation Browser' },
    });
    assert.equal(pairRes.status, 201);
    const pairBody = pairRes.json();
    deviceId = pairBody.deviceId;
    deviceToken = pairBody.deviceToken;

    const claimRes = await invokeApp(app1, {
      method: 'POST',
      url: '/api/devices/claim',
      body: { deviceId, claimCode: pairBody.claimCode, deviceLabel: 'Pixel 9' },
    });
    assert.equal(claimRes.status, 200);
    companionToken = claimRes.json().companionToken;

    // Verify zero plaintext tokens or claim codes stored in DB
    const pairingRow = await db1.get(`SELECT * FROM device_pairings WHERE id = ?`, [deviceId]);
    assert.equal(pairingRow.claim_code_hash, null); // Single-use cleared
    const tokenRows = await db1.all(`SELECT * FROM device_tokens WHERE device_id = ?`, [deviceId]);
    assert.equal(tokenRows.length, 2);
    for (const r of tokenRows) {
      assert.match(r.token_hash, /^[0-9a-f]{64}$/);
      assert.notEqual(r.token_hash, deviceToken);
      assert.notEqual(r.token_hash, companionToken);
    }

    // Run sync interactive scan linked to device + workspace
    const analyzeRes = await invokeApp(app1, {
      method: 'POST',
      url: '/api/analyze?sync=true',
      headers: {
        'x-device-token': companionToken,
        authorization: `Bearer ${workspaceToken}`,
      },
      body: { message: SENSITIVE_SAMPLE, demoMode: true, source: 'whatsapp', sourceApp: 'WhatsApp' },
    });
    assert.equal(analyzeRes.status, 200);
    const analyzeBody = analyzeRes.json();
    scanId = analyzeBody.jobId;
    scanAccessToken = analyzeBody.accessToken;
    assert.equal(analyzeBody.job.status, 'completed');

    // Create an interrupted queued scan directly before simulating restart crash
    const interrupted = await orch1.createAuthorizedJob({
      message: 'URGENT! OTP 112233 verify link immediately.',
      demoMode: true,
      workspaceId,
    });
    interruptedScanId = interrupted.job.id;
    interruptedAccessToken = interrupted.accessToken;
    await db1.run(`UPDATE interactive_scans SET status = 'running' WHERE id = ?`, [interruptedScanId]);

    // Check raw PII never leaks into interactive_scans or device_synced_scans columns
    const scanRow = await db1.get(`SELECT * FROM interactive_scans WHERE id = ?`, [scanId]);
    assert.equal(scanRow.access_token_hash.includes(scanAccessToken), false);
    assert.match(scanRow.access_token_hash, /^[0-9a-f]{64}$/);
    assert.equal(scanRow.message_preview.includes('778899'), false);
    assert.equal(scanRow.message_preview.includes('9876543210'), false);
    assert.equal(scanRow.message_preview.includes('trap@example.com'), false);

    // Expired device tokens are rejected cleanly
    const expSync = new DeviceSyncService({ db: db1, tokenTtlMs: -10 });
    const expPair = await expSync.createPairing({ deviceLabel: 'Short TTL' });
    assert.equal(await expSync.verifyToken(expPair.deviceToken), null);
  } finally {
    await db1.close();
  }

  // --- Process 2 (fresh instances after restart, zero shared memory) ---
  const db2 = new SqliteDatabase({ dbPath });
  try {
    const sync2 = new DeviceSyncService({ db: db2 });
    const orch2 = new AnalysisOrchestrator({ db: db2 });
    const recRes = await orch2.recoverInterruptedScans({ staleMs: 0, force: true });
    assert.equal(recRes.recoveredCount, 1);

    const app2 = createApp({
      db: db2,
      syncService: sync2,
      orchestrator: orch2,
      pairRateLimitMax: 20,
      analyzeRateLimitMax: 50,
    });

    // 1. Workspace device listing survives restart
    const wsDevicesRes = await invokeApp(app2, {
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${workspaceToken}` },
    });
    assert.equal(wsDevicesRes.status, 200);
    assert.equal(wsDevicesRes.json().devices.length, 1);
    assert.equal(wsDevicesRes.json().devices[0].deviceId, deviceId);
    assert.equal(wsDevicesRes.json().devices[0].companionConnected, true);
    assert.equal(wsDevicesRes.json().devices[0].scanCount, 1);
    assert.equal(JSON.stringify(wsDevicesRes.json()).includes(deviceToken), false);
    assert.equal(JSON.stringify(wsDevicesRes.json()).includes(companionToken), false);

    // 2. Device & companion tokens still authenticate and return redacted synced scans after restart
    const syncedRes = await invokeApp(app2, {
      method: 'GET',
      url: '/api/devices/scans',
      headers: { authorization: `Bearer ${companionToken}` },
    });
    assert.equal(syncedRes.status, 200);
    assert.equal(syncedRes.json().scans.length, 1);
    assert.equal(syncedRes.json().scans[0].scanId, scanId);
    assert.equal(syncedRes.json().scans[0].status, 'completed');
    assert.equal(syncedRes.text.includes('778899'), false);
    assert.equal(syncedRes.text.includes('9876543210'), false);
    assert.equal(syncedRes.text.includes('trap@example.com'), false);

    // 3. Completed interactive scan state recovers on GET and SSE stream after restart
    const getScanRes = await invokeApp(app2, {
      method: 'GET',
      url: `/api/analyze/${scanId}`,
      headers: { authorization: `Bearer ${scanAccessToken}` },
    });
    assert.equal(getScanRes.status, 200);
    assert.equal(getScanRes.json().job.status, 'completed');
    assert.equal(getScanRes.json().job.finalReport.concernLevel, 'HIGH CONCERN');

    const streamRes = await invokeApp(app2, {
      method: 'GET',
      url: `/api/analyze/${scanId}/stream`,
      headers: { authorization: `Bearer ${scanAccessToken}` },
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.text.includes(`"id":"${scanId}"`));
    assert.ok(streamRes.text.includes('"status":"completed"'));

    // 4. Interrupted mid-flight scan was safely marked failed rather than stuck running
    const interruptedRes = await invokeApp(app2, {
      method: 'GET',
      url: `/api/analyze/${interruptedScanId}`,
      headers: { authorization: `Bearer ${interruptedAccessToken}` },
    });
    assert.equal(interruptedRes.status, 200);
    assert.equal(interruptedRes.json().job.status, 'failed');
    assert.match(interruptedRes.json().job.error, /interrupted/i);

    // 5. Companion can keep syncing scans after backend restart without re-pairing
    const postRestartAnalyze = await invokeApp(app2, {
      method: 'POST',
      url: '/api/analyze?sync=true',
      headers: { 'x-device-token': companionToken },
      body: { message: 'Reminder: meeting moved to Friday 2 PM in Room 101.', demoMode: true, source: 'sms' },
    });
    assert.equal(postRestartAnalyze.status, 200);

    const syncedAfter = await invokeApp(app2, {
      method: 'GET',
      url: `/api/devices/${deviceId}/scans`,
      headers: { authorization: `Bearer ${workspaceToken}` },
    });
    assert.equal(syncedAfter.status, 200);
    assert.equal(syncedAfter.json().scans.length, 2);

    // 6. Revocation via workspace disconnect invalidates tokens immediately and persists across queries
    const revokeRes = await invokeApp(app2, {
      method: 'POST',
      url: `/api/devices/${deviceId}/disconnect`,
      headers: { authorization: `Bearer ${workspaceToken}` },
    });
    assert.equal(revokeRes.status, 200);

    const afterRevokeCompanion = await invokeApp(app2, {
      method: 'POST',
      url: '/api/analyze?sync=true',
      headers: { 'x-device-token': companionToken },
      body: { message: SENSITIVE_SAMPLE, demoMode: true },
    });
    assert.equal(afterRevokeCompanion.status, 401);
  } finally {
    await db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite concurrency & cross-workspace isolation on device sync and interactive scans', async () => {
  const db = new SqliteDatabase({ dbPath: ':memory:' });
  try {
    const auth = new WorkspaceAuthService(db);
    const sync = new DeviceSyncService({ db });
    const orch = new AnalysisOrchestrator({ db });
    const app = createApp({ db, syncService: sync, orchestrator: orch, pairRateLimitMax: 30, analyzeRateLimitMax: 50 });

    const wsA = await auth.createWorkspace({ label: 'Tenant A' });
    const wsB = await auth.createWorkspace({ label: 'Tenant B' });

    const pairA = (
      await invokeApp(app, {
        method: 'POST',
        url: '/api/devices/pair',
        headers: { authorization: `Bearer ${wsA.workspaceToken}` },
        body: { deviceLabel: 'Tenant A Device' },
      })
    ).json();

    // Cross-workspace claim attempt with Tenant B header must be rejected
    const crossClaim = await invokeApp(app, {
      method: 'POST',
      url: '/api/devices/claim',
      headers: { 'x-workspace-token': wsB.workspaceToken },
      body: { deviceId: pairA.deviceId, claimCode: pairA.claimCode },
    });
    assert.equal(crossClaim.status, 404);

    // Concurrent claims racing for the same claimCode: strictly 1 succeeds!
    const concurrentClaims = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        sync.claimPairing({
          deviceId: pairA.deviceId,
          claimCode: pairA.claimCode,
          deviceLabel: `Racer ${i}`,
          workspaceId: wsA.workspace.id,
        })
      )
    );
    const claimWins = concurrentClaims.filter((c) => c.ok);
    assert.equal(claimWins.length, 1);
    const companionA = claimWins[0].companionToken;

    // Tenant B cannot see, query, mix tokens, or disconnect Tenant A's device
    const listB = await invokeApp(app, {
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    });
    assert.equal(listB.status, 200);
    assert.equal(listB.json().devices.length, 0);

    const crossScansRoute = await invokeApp(app, {
      method: 'GET',
      url: `/api/devices/${pairA.deviceId}/scans`,
      headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    });
    assert.equal(crossScansRoute.status, 404);

    const crossTokenHeader = await invokeApp(app, {
      method: 'GET',
      url: '/api/devices/scans',
      headers: {
        authorization: `Bearer ${companionA}`,
        'x-workspace-token': wsB.workspaceToken,
      },
    });
    assert.equal(crossTokenHeader.status, 404);

    const crossDisconnect = await invokeApp(app, {
      method: 'POST',
      url: `/api/devices/${pairA.deviceId}/disconnect`,
      headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    });
    assert.equal(crossDisconnect.status, 404);

    const mixedAnalyze = await invokeApp(app, {
      method: 'POST',
      url: '/api/analyze?sync=true',
      headers: {
        authorization: `Bearer ${wsB.workspaceToken}`,
        'x-device-token': companionA,
      },
      body: { message: SENSITIVE_SAMPLE, demoMode: true },
    });
    assert.equal(mixedAnalyze.status, 401);

    // Concurrent runJob race on the same interactive scan: only 1 executes
    const createdScan = await orch.createAuthorizedJob({
      message: SENSITIVE_SAMPLE,
      demoMode: true,
      workspaceId: wsA.workspace.id,
      deviceId: pairA.deviceId,
    });

    const raceResults = await Promise.allSettled([
      orch.runJob(createdScan.job.id, { mode: 'demo' }),
      orch.runJob(createdScan.job.id, { mode: 'demo' }),
    ]);
    assert.equal(raceResults.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(raceResults.filter((r) => r.status === 'rejected').length, 1);

    // Cross-workspace scan read with Tenant B token rejected
    const crossReadScan = await invokeApp(app, {
      method: 'GET',
      url: `/api/analyze/${createdScan.job.id}`,
      headers: {
        authorization: `Bearer ${createdScan.accessToken}`,
        'x-workspace-token': wsB.workspaceToken,
      },
    });
    assert.equal(crossReadScan.status, 404);

    // Owner workspace + access token reads cleanly
    const ownerReadScan = await invokeApp(app, {
      method: 'GET',
      url: `/api/analyze/${createdScan.job.id}`,
      headers: {
        authorization: `Bearer ${createdScan.accessToken}`,
        'x-workspace-token': wsA.workspaceToken,
      },
    });
    assert.equal(ownerReadScan.status, 200);
    assert.equal(ownerReadScan.json().job.status, 'completed');

    // Out-of-order stale 'running' sync does not overwrite completed scan
    await sync.recordScan(pairA.deviceId, ownerReadScan.json().job);
    await sync.recordScan(pairA.deviceId, { ...ownerReadScan.json().job, status: 'running', completedAt: null, finalReport: null });
    await sync.flushPendingWrites();
    const afterStale = await sync.listScans(companionA);
    assert.equal(afterStale.scans.length, 1);
    assert.equal(afterStale.scans[0].status, 'completed');
    assert.ok(afterStale.scans[0].finalReport);
  } finally {
    await db.close();
  }
});

test('Live Neon PostgreSQL: migration 003, persistent device sync, interactive scan recovery, concurrency & isolation', async (t) => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    t.skip('TEST_DATABASE_URL not configured in environment');
    return;
  }

  const pg1 = new PostgresDatabase({ connectionString: testDbUrl });
  const pg2 = new PostgresDatabase({ connectionString: testDbUrl });
  const createdWorkspaceIds = [];

  try {
    await pg1.runMigrations();
    const readiness = await pg1.verifyMigrationReadiness();
    assert.equal(readiness.ready, true);
    assert.ok(readiness.appliedMigrations.includes('003_device_sync_and_interactive_scans'));

    const auth1 = new WorkspaceAuthService(pg1);
    const wsA = await auth1.createWorkspace({ label: 'Neon Persist A' });
    const wsB = await auth1.createWorkspace({ label: 'Neon Persist B' });
    createdWorkspaceIds.push(wsA.workspace.id, wsB.workspace.id);

    const sync1 = new DeviceSyncService({ db: pg1 });
    const orch1 = new AnalysisOrchestrator({ db: pg1 });
    const app1 = createApp({
      db: pg1,
      syncService: sync1,
      orchestrator: orch1,
      pairRateLimitMax: 30,
      analyzeRateLimitMax: 50,
    });

    // Instance 1 creates pairing
    const pairRes = await invokeApp(app1, {
      method: 'POST',
      url: '/api/devices/pair',
      headers: { authorization: `Bearer ${wsA.workspaceToken}` },
      body: { deviceLabel: 'Neon Companion Host' },
    });
    assert.equal(pairRes.status, 201);
    const pairA = pairRes.json();

    // Concurrent claims against Neon FOR UPDATE row locking across pg1 + pg2 pools
    const syncClaim2 = new DeviceSyncService({ db: pg2 });
    const [claim1, claim2] = await Promise.all([
      sync1.claimPairing({ deviceId: pairA.deviceId, claimCode: pairA.claimCode, deviceLabel: 'Phone 1' }),
      syncClaim2.claimPairing({ deviceId: pairA.deviceId, claimCode: pairA.claimCode, deviceLabel: 'Phone 2' }),
    ]);
    const winners = [claim1, claim2].filter((c) => c.ok);
    assert.equal(winners.length, 1);
    const companionToken = winners[0].companionToken;

    // Run sync interactive scan on Instance 1
    const scanRes = await invokeApp(app1, {
      method: 'POST',
      url: '/api/analyze?sync=true',
      headers: {
        'x-device-token': companionToken,
        authorization: `Bearer ${wsA.workspaceToken}`,
      },
      body: { message: SENSITIVE_SAMPLE, demoMode: true, source: 'whatsapp' },
    });
    assert.equal(scanRes.status, 200);
    const scanBody = scanRes.json();

    // Simulate backend restart: fresh instances on pg2
    const sync2 = new DeviceSyncService({ db: pg2 });
    const orch2 = new AnalysisOrchestrator({ db: pg2 });
    const app2 = createApp({
      db: pg2,
      syncService: sync2,
      orchestrator: orch2,
      pairRateLimitMax: 30,
      analyzeRateLimitMax: 50,
    });

    const recoveredDevices = await invokeApp(app2, {
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${wsA.workspaceToken}` },
    });
    assert.equal(recoveredDevices.status, 200);
    assert.equal(recoveredDevices.json().devices.length, 1);
    assert.equal(recoveredDevices.json().devices[0].deviceId, pairA.deviceId);
    assert.equal(recoveredDevices.json().devices[0].scanCount, 1);

    const recoveredSynced = await invokeApp(app2, {
      method: 'GET',
      url: '/api/devices/scans',
      headers: { authorization: `Bearer ${companionToken}` },
    });
    assert.equal(recoveredSynced.status, 200);
    assert.equal(recoveredSynced.json().scans.length, 1);
    assert.equal(recoveredSynced.json().scans[0].scanId, scanBody.jobId);
    assert.equal(recoveredSynced.text.includes('778899'), false);

    const recoveredScan = await invokeApp(app2, {
      method: 'GET',
      url: `/api/analyze/${scanBody.jobId}`,
      headers: {
        authorization: `Bearer ${scanBody.accessToken}`,
        'x-workspace-token': wsA.workspaceToken,
      },
    });
    assert.equal(recoveredScan.status, 200);
    assert.equal(recoveredScan.json().job.status, 'completed');
    assert.equal(recoveredScan.json().job.finalReport.concernLevel, 'HIGH CONCERN');

    // Tenant B isolation on Neon
    const isolatedRead = await invokeApp(app2, {
      method: 'GET',
      url: `/api/analyze/${scanBody.jobId}`,
      headers: {
        authorization: `Bearer ${scanBody.accessToken}`,
        'x-workspace-token': wsB.workspaceToken,
      },
    });
    assert.equal(isolatedRead.status, 404);

    const isolatedDisconnect = await invokeApp(app2, {
      method: 'POST',
      url: `/api/devices/${pairA.deviceId}/disconnect`,
      headers: { authorization: `Bearer ${wsB.workspaceToken}` },
    });
    assert.equal(isolatedDisconnect.status, 404);
  } finally {
    for (const id of createdWorkspaceIds) {
      await pg1.run(`DELETE FROM workspaces WHERE id = ?`, [id]).catch(() => {});
    }
    await pg1.close().catch(() => {});
    await pg2.close().catch(() => {});
  }
});
