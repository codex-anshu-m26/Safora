import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import {
  AnalyzeRequestSchema,
  DeviceClaimRequestSchema,
  DevicePairRequestSchema,
} from './schemas/analysisSchemas.js';
import { AnalysisOrchestrator, orchestrator } from './orchestrator/orchestrator.js';
import { getGeminiConfig } from './services/geminiService.js';
import {
  getDatabaseConfig,
  getRuntimeDatabase,
  resolveAsyncDatabase,
} from './db/databaseConfig.js';
import { ALLOWLISTED_TOOLS } from './tools/toolRegistry.js';
import { DeviceSyncService, deviceSyncService } from './services/deviceSyncService.js';
import { WorkspaceAuthService, workspaceAuthService } from './services/workspaceAuthService.js';
import { createAutomationRouter } from './routes/automationRoutes.js';

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

export function createApp(options = {}) {
  const app = express();
  const explicitDb = options.db || options.automationDeps?.db || options.automationDeps?.runtimeDb || null;
  const isRawSqlite =
    explicitDb && typeof explicitDb.prepare === 'function' && typeof explicitDb.all !== 'function';
  const runtimeDb = explicitDb
    ? isRawSqlite
      ? resolveAsyncDatabase(explicitDb)
      : explicitDb
    : getRuntimeDatabase();
  app.locals.db = runtimeDb;

  const isFullAdapter =
    runtimeDb &&
    typeof runtimeDb.get === 'function' &&
    typeof runtimeDb.all === 'function' &&
    typeof runtimeDb.run === 'function' &&
    typeof runtimeDb.withTransaction === 'function';

  const authService =
    options.automationDeps?.auth ||
    (explicitDb && isFullAdapter ? new WorkspaceAuthService(runtimeDb) : workspaceAuthService);

  const syncService =
    options.syncService ||
    (explicitDb && isFullAdapter ? new DeviceSyncService({ db: runtimeDb }) : deviceSyncService);

  const scanOrchestrator =
    options.orchestrator ||
    (explicitDb && isFullAdapter ? new AnalysisOrchestrator({ db: runtimeDb }) : orchestrator);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin(origin, callback) {
        // Allow requests with no origin (curl, health checks, server-to-server)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('CORS origin not allowed.'));
      },
      methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Device-Token',
        'X-Webhook-Secret',
        'X-Workspace-Token',
      ],
    })
  );

  app.use(express.json({ limit: '32kb' }));

  const trustProxy =
    process.env.TRUST_PROXY !== undefined
      ? Number(process.env.TRUST_PROXY) || false
      : process.env.NODE_ENV === 'production'
      ? 1
      : false;
  app.set('trust proxy', trustProxy);

  const analyzeLimiter = rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
    max: Number(options.analyzeRateLimitMax || process.env.RATE_LIMIT_MAX_REQUESTS || 30),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { ip: false },
    keyGenerator: (req) => req.ip || 'unknown-client',
    message: { error: 'Too many analysis requests. Please wait a moment and try again.' },
  });

  const pairingLimiter = rateLimit({
    windowMs: Number(process.env.PAIR_RATE_LIMIT_WINDOW_MS || 60000),
    max: Number(options.pairRateLimitMax || process.env.PAIR_RATE_LIMIT_MAX || 5),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { ip: false },
    keyGenerator: (req) => req.ip || 'unknown-client',
    message: { error: 'Too many device pairing attempts. Please wait a minute and try again.' },
  });

  const deviceActionLimiter = rateLimit({
    windowMs: 60000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { ip: false },
    keyGenerator: (req) => req.ip || 'unknown-client',
    message: { error: 'Too many device sync requests. Please slow down.' },
  });

  app.get('/api/health', (_req, res) => {
    const gemini = getGeminiConfig();
    res.json({
      status: 'ok',
      service: 'SAFORA Backend',
      databaseDriver: runtimeDb?.driver || getDatabaseConfig().driver,
      geminiConfigured: gemini.isConfigured,
      geminiModel: gemini.model,
      allowlistedTools: ALLOWLISTED_TOOLS,
      timestamp: new Date().toISOString(),
    });
  });

  function extractBearerToken(req) {
    const authHeader = req.headers?.authorization;
    if (typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
    return match ? match[1] : null;
  }

  async function resolveOptionalWorkspace(req, { allowBearerAsWorkspace = false } = {}) {
    const headerWs = req.headers?.['x-workspace-token'];
    const rawToken =
      typeof headerWs === 'string' && headerWs.trim()
        ? headerWs.trim()
        : allowBearerAsWorkspace
        ? extractBearerToken(req)
        : null;

    if (!rawToken) {
      return { provided: false, workspace: null };
    }
    const workspace = await authService.verifyWorkspaceToken(rawToken);
    return { provided: true, workspace };
  }

  app.post(
    '/api/analyze',
    analyzeLimiter,
    asyncHandler(async (req, res) => {
      const parsed = AnalyzeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid analysis request payload.',
          details: parsed.error.issues.map((i) => i.message),
        });
      }

      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: true });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }

      const rawDeviceToken = req.headers?.['x-device-token'];
      let pairedDevice = null;
      if (typeof rawDeviceToken === 'string' && rawDeviceToken.trim()) {
        pairedDevice = await syncService.verifyToken(rawDeviceToken.trim());
        if (!pairedDevice) {
          return res.status(401).json({ error: 'Invalid or disconnected device token.' });
        }
        if (
          wsCtx.workspace &&
          pairedDevice.workspaceId &&
          pairedDevice.workspaceId !== wsCtx.workspace.id
        ) {
          return res.status(401).json({ error: 'Device does not belong to active workspace.' });
        }
      }

      const effectiveWorkspaceId = wsCtx.workspace?.id || pairedDevice?.workspaceId || null;

      const { message, demoMode, simulateToolFailure, source, sourceApp } = parsed.data;
      const { job, accessToken } = await scanOrchestrator.createAuthorizedJob({
        message,
        demoMode,
        simulateToolFailure,
        source,
        sourceApp: sourceApp || null,
        workspaceId: effectiveWorkspaceId,
        deviceId: pairedDevice?.deviceId || null,
      });

      if (job.mode === 'unavailable') {
        const failedJob = await scanOrchestrator.runJob(job.id);
        if (pairedDevice) {
          await syncService.recordScan(pairedDevice.deviceId, failedJob);
        }
        return res.status(503).json({
          error: failedJob.error,
          code: 'GEMINI_NOT_CONFIGURED',
          jobId: failedJob.id,
          job: failedJob,
        });
      }

      // Optional synchronous execution for automated scripts/tests
      if (req.query.sync === 'true') {
        const completed = await scanOrchestrator.runJob(job.id);
        if (pairedDevice) {
          await syncService.recordScan(pairedDevice.deviceId, completed);
        }
        return res.status(200).json({ jobId: completed.id, accessToken, job: completed });
      }

      // Record initial queued status and serialize live running -> completed/failed transitions
      let syncChain = Promise.resolve();
      const enqueueDeviceSync = (snapshot) => {
        if (!pairedDevice || !snapshot) return;
        syncChain = syncChain
          .then(() => syncService.recordScan(pairedDevice.deviceId, snapshot))
          .catch(() => {});
      };

      let unsubscribeSync = null;
      if (pairedDevice) {
        enqueueDeviceSync(job);
        unsubscribeSync = scanOrchestrator.subscribe(job.id, (snapshot) => {
          enqueueDeviceSync(snapshot);
          if (snapshot.status === 'completed' || snapshot.status === 'failed') {
            unsubscribeSync?.();
            unsubscribeSync = null;
          }
        });
      }

      // Async execution so frontend can stream real-time step/agent/tool progress via SSE
      scanOrchestrator
        .runJob(job.id)
        .then(async (completed) => {
          unsubscribeSync?.();
          enqueueDeviceSync(completed);
          await syncChain;
        })
        .catch(async (err) => {
          unsubscribeSync?.();
          console.error(`[SAFORA] Background job ${job.id} failed:`, err?.message || 'Unknown error');
          const latest = await scanOrchestrator.getPublicJob(job.id).catch(() => null);
          enqueueDeviceSync(latest);
          await syncChain;
        });

      return res.status(202).json({ jobId: job.id, accessToken, job });
    })
  );

  // Persistent Companion Device Pairing & Minimized Scan Sync routes
  app.post(
    '/api/devices/pair',
    pairingLimiter,
    asyncHandler(async (req, res) => {
      const parsed = DevicePairRequestSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid pairing request.',
        });
      }
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: true });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }

      const pairing = await syncService.createPairing({
        deviceLabel: parsed.data.deviceLabel,
        workspaceId: wsCtx.workspace?.id || null,
      });
      if (!pairing.ok) {
        return res.status(503).json({ error: pairing.error });
      }
      const { ok: _ok, ...payload } = pairing;
      return res.status(201).json(payload);
    })
  );

  app.post(
    '/api/devices/claim',
    pairingLimiter,
    asyncHandler(async (req, res) => {
      const parsed = DeviceClaimRequestSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid pairing code format.',
        });
      }
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: false });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }

      const result = await syncService.claimPairing({
        deviceId: parsed.data.deviceId,
        claimCode: parsed.data.claimCode,
        deviceLabel: parsed.data.deviceLabel || null,
        workspaceId: wsCtx.workspace?.id || null,
      });
      if (!result.ok) {
        return res.status(404).json({ error: result.error });
      }
      return res.status(200).json({
        deviceId: result.deviceId,
        deviceLabel: result.deviceLabel,
        companionToken: result.companionToken,
      });
    })
  );

  app.get(
    '/api/devices/scans',
    deviceActionLimiter,
    asyncHandler(async (req, res) => {
      const token = extractBearerToken(req);
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: false });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }

      const data = await syncService.listScans(token, {
        workspaceId: wsCtx.workspace?.id || null,
        source: typeof req.query.source === 'string' ? req.query.source : null,
        concernLevel: typeof req.query.concernLevel === 'string' ? req.query.concernLevel : null,
        limit: req.query.limit,
      });
      if (!data) {
        return res.status(404).json({ error: 'Device pairing not found.' });
      }
      return res.json(data);
    })
  );

  app.post(
    '/api/devices/disconnect',
    deviceActionLimiter,
    asyncHandler(async (req, res) => {
      const token = extractBearerToken(req);
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: false });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }

      const ok = await syncService.disconnect(token, {
        workspaceId: wsCtx.workspace?.id || null,
      });
      if (!ok) {
        return res.status(404).json({ error: 'Device pairing not found.' });
      }
      return res.json({ disconnected: true });
    })
  );

  // Workspace-authenticated device management endpoints for persistent dashboard recovery
  app.get(
    '/api/devices',
    deviceActionLimiter,
    asyncHandler(async (req, res) => {
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: true });
      if (!wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }
      const devices = await syncService.listDevicesForWorkspace(wsCtx.workspace.id);
      return res.json({ devices });
    })
  );

  app.get(
    '/api/devices/:deviceId/scans',
    deviceActionLimiter,
    asyncHandler(async (req, res) => {
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: true });
      if (!wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }
      const data = await syncService.listScansForWorkspaceDevice({
        deviceId: req.params.deviceId,
        workspaceId: wsCtx.workspace.id,
        source: typeof req.query.source === 'string' ? req.query.source : null,
        concernLevel: typeof req.query.concernLevel === 'string' ? req.query.concernLevel : null,
        limit: req.query.limit,
      });
      if (!data) {
        return res.status(404).json({ error: 'Device pairing not found.' });
      }
      return res.json(data);
    })
  );

  app.post(
    '/api/devices/:deviceId/disconnect',
    deviceActionLimiter,
    asyncHandler(async (req, res) => {
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: true });
      if (!wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }
      const ok = await syncService.disconnectDeviceForWorkspace({
        deviceId: req.params.deviceId,
        workspaceId: wsCtx.workspace.id,
      });
      if (!ok) {
        return res.status(404).json({ error: 'Device pairing not found.' });
      }
      return res.json({ disconnected: true });
    })
  );

  app.get(
    '/api/analyze/:id',
    asyncHandler(async (req, res) => {
      const token = extractBearerToken(req);
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: false });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }
      const workspaceId = wsCtx.workspace?.id || null;

      if (!(await scanOrchestrator.verifyAccess(req.params.id, token, { workspaceId }))) {
        return res.status(404).json({ error: 'Analysis scan not found.' });
      }
      const job = await scanOrchestrator.getPublicJob(req.params.id, { workspaceId });
      if (!job) {
        return res.status(404).json({ error: 'Analysis scan not found.' });
      }
      return res.json({ job });
    })
  );

  app.get(
    '/api/analyze/:id/stream',
    asyncHandler(async (req, res) => {
      const token = extractBearerToken(req);
      const wsCtx = await resolveOptionalWorkspace(req, { allowBearerAsWorkspace: false });
      if (wsCtx.provided && !wsCtx.workspace) {
        return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
      }
      const workspaceId = wsCtx.workspace?.id || null;

      if (!(await scanOrchestrator.verifyAccess(req.params.id, token, { workspaceId }))) {
        return res.status(404).json({ error: 'Analysis scan not found.' });
      }
      const initial = await scanOrchestrator.getPublicJob(req.params.id, { workspaceId });
      if (!initial) {
        return res.status(404).json({ error: 'Analysis scan not found.' });
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const sendSnapshot = (snapshot) => {
        res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      };

      sendSnapshot(initial);

      if (initial.status === 'completed' || initial.status === 'failed' || initial.status === 'incomplete') {
        res.end();
        return;
      }

      const unsubscribe = scanOrchestrator.subscribe(req.params.id, (snapshot) => {
        sendSnapshot(snapshot);
        if (
          snapshot.status === 'completed' ||
          snapshot.status === 'failed' ||
          snapshot.status === 'incomplete'
        ) {
          unsubscribe();
          res.end();
        }
      });

      req.on('close', () => {
        unsubscribe();
      });
    })
  );

  app.use(
    '/api',
    createAutomationRouter({
      db: isFullAdapter ? runtimeDb : null,
      runtimeDb,
      auth: authService,
      ...(options.automationDeps || {}),
      rateLimiter: analyzeLimiter,
    })
  );

  app.use((err, _req, res, _next) => {
    const status = err?.message?.includes('CORS') ? 403 : 500;
    res.status(status).json({
      error: status === 403 ? 'Origin not permitted by CORS policy.' : 'Internal server error.',
    });
  });

  return app;
}
