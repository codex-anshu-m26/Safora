import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import {
  AnalyzeRequestSchema,
  DeviceClaimRequestSchema,
  DevicePairRequestSchema,
} from './schemas/analysisSchemas.js';
import { orchestrator } from './orchestrator/orchestrator.js';
import { getGeminiConfig } from './services/geminiService.js';
import { ALLOWLISTED_TOOLS } from './tools/toolRegistry.js';
import { deviceSyncService } from './services/deviceSyncService.js';
import { createAutomationRouter } from './routes/automationRoutes.js';

export function createApp(options = {}) {
  const app = express();
  const syncService = options.syncService || deviceSyncService;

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
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Token', 'X-Webhook-Secret'],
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

  app.post('/api/analyze', analyzeLimiter, async (req, res) => {
    const parsed = AnalyzeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid analysis request payload.',
        details: parsed.error.issues.map((i) => i.message),
      });
    }

    const rawDeviceToken = req.headers?.['x-device-token'];
    let pairedDevice = null;
    if (typeof rawDeviceToken === 'string' && rawDeviceToken.trim()) {
      pairedDevice = syncService.verifyToken(rawDeviceToken.trim());
      if (!pairedDevice) {
        return res.status(401).json({ error: 'Invalid or disconnected device token.' });
      }
    }

    const { message, demoMode, simulateToolFailure, source, sourceApp } = parsed.data;
    const { job, accessToken } = orchestrator.createAuthorizedJob({
      message,
      demoMode,
      simulateToolFailure,
      source,
      sourceApp: sourceApp || null,
    });

    if (job.mode === 'unavailable') {
      const failedJob = await orchestrator.runJob(job.id);
      if (pairedDevice) {
        syncService.recordScan(pairedDevice.deviceId, failedJob);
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
      const completed = await orchestrator.runJob(job.id);
      if (pairedDevice) {
        syncService.recordScan(pairedDevice.deviceId, completed);
      }
      return res.status(200).json({ jobId: completed.id, accessToken, job: completed });
    }

    // Record initial queued status and sync live running -> completed/failed transitions
    let unsubscribeSync = null;
    if (pairedDevice) {
      syncService.recordScan(pairedDevice.deviceId, job);
      unsubscribeSync = orchestrator.subscribe(job.id, (snapshot) => {
        syncService.recordScan(pairedDevice.deviceId, snapshot);
        if (snapshot.status === 'completed' || snapshot.status === 'failed') {
          unsubscribeSync?.();
          unsubscribeSync = null;
        }
      });
    }

    // Async execution so frontend can stream real-time step/agent/tool progress via SSE
    orchestrator
      .runJob(job.id)
      .then((completed) => {
        unsubscribeSync?.();
        if (pairedDevice) {
          syncService.recordScan(pairedDevice.deviceId, completed);
        }
      })
      .catch((err) => {
        unsubscribeSync?.();
        console.error(`[SAFORA] Background job ${job.id} failed:`, err?.message || 'Unknown error');
        const latest = orchestrator.getPublicJob(job.id);
        if (pairedDevice && latest) {
          syncService.recordScan(pairedDevice.deviceId, latest);
        }
      });

    return res.status(202).json({ jobId: job.id, accessToken, job });
  });

  // Phase 2A: Companion device pairing & minimized scan sync routes
  app.post('/api/devices/pair', pairingLimiter, (req, res) => {
    const parsed = DevicePairRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid pairing request.',
      });
    }
    const pairing = syncService.createPairing({
      deviceLabel: parsed.data.deviceLabel,
    });
    if (!pairing.ok) {
      return res.status(503).json({ error: pairing.error });
    }
    const { ok: _ok, ...payload } = pairing;
    return res.status(201).json(payload);
  });

  app.post('/api/devices/claim', pairingLimiter, (req, res) => {
    const parsed = DeviceClaimRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid pairing code format.',
      });
    }
    const result = syncService.claimPairing({
      deviceId: parsed.data.deviceId,
      claimCode: parsed.data.claimCode,
      deviceLabel: parsed.data.deviceLabel || null,
    });
    if (!result.ok) {
      return res.status(404).json({ error: result.error });
    }
    return res.status(200).json({
      deviceId: result.deviceId,
      deviceLabel: result.deviceLabel,
      companionToken: result.companionToken,
    });
  });

  app.get('/api/devices/scans', deviceActionLimiter, (req, res) => {
    const token = extractBearerToken(req);
    const data = syncService.listScans(token, {
      source: typeof req.query.source === 'string' ? req.query.source : null,
      concernLevel: typeof req.query.concernLevel === 'string' ? req.query.concernLevel : null,
      limit: req.query.limit,
    });
    if (!data) {
      return res.status(404).json({ error: 'Device pairing not found.' });
    }
    return res.json(data);
  });

  app.post('/api/devices/disconnect', deviceActionLimiter, (req, res) => {
    const token = extractBearerToken(req);
    const ok = syncService.disconnect(token);
    if (!ok) {
      return res.status(404).json({ error: 'Device pairing not found.' });
    }
    return res.json({ disconnected: true });
  });

  app.get('/api/analyze/:id', (req, res) => {
    const token = extractBearerToken(req);
    if (!orchestrator.verifyAccess(req.params.id, token)) {
      return res.status(404).json({ error: 'Analysis scan not found.' });
    }
    const job = orchestrator.getPublicJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Analysis scan not found.' });
    }
    return res.json({ job });
  });

  app.get('/api/analyze/:id/stream', (req, res) => {
    const token = extractBearerToken(req);
    if (!orchestrator.verifyAccess(req.params.id, token)) {
      return res.status(404).json({ error: 'Analysis scan not found.' });
    }
    const initial = orchestrator.getPublicJob(req.params.id);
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

    if (initial.status === 'completed' || initial.status === 'failed') {
      res.end();
      return;
    }

    const unsubscribe = orchestrator.subscribe(req.params.id, (snapshot) => {
      sendSnapshot(snapshot);
      if (snapshot.status === 'completed' || snapshot.status === 'failed') {
        unsubscribe();
        res.end();
      }
    });

    req.on('close', () => {
      unsubscribe();
    });
  });

  app.use(
    '/api',
    createAutomationRouter({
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
