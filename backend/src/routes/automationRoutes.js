import express from 'express';
import {
  ApprovalDecisionSchema,
  AutomationSettingsPatchSchema,
  IngestEventSchema,
  RetentionUpdateSchema,
  SourceConnectSchema,
  SourceStatusUpdateSchema,
  ThreatStatusUpdateSchema,
  WorkspaceCreateSchema,
} from '../schemas/automationSchemas.js';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';
import { workspaceAuthService } from '../services/workspaceAuthService.js';
import { notificationService } from '../services/notificationService.js';
import {
  ingestionService,
  SUPPORTED_SOURCE_DEFINITIONS,
} from '../services/ingestionService.js';
import { responseExecutor } from '../services/responseExecutor.js';
import { backgroundWorker } from '../services/jobWorker.js';
import { dbMaintenance } from '../services/dbMaintenance.js';
import { automationBus } from '../services/automationBus.js';

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

export function createAutomationRouter({
  db = null,
  runtimeDb = null,
  auth = workspaceAuthService,
  notifier = notificationService,
  ingestion = ingestionService,
  executor = responseExecutor,
  worker = backgroundWorker,
  maintenance = dbMaintenance,
  rateLimiter = (_req, _res, next) => next(),
} = {}) {
  const activeDb = resolveAsyncDatabase(db || runtimeDb);
  const router = express.Router();

  function extractBearer(req) {
    const raw = req.headers?.authorization;
    if (typeof raw !== 'string') return null;
    const match = raw.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
    return match ? match[1] : null;
  }

  const requireWorkspace = asyncHandler(async (req, res, next) => {
    const token = extractBearer(req);
    const ws = await auth.verifyWorkspaceToken(token);
    if (!ws) {
      return res.status(401).json({ error: 'Valid workspace Bearer token required.' });
    }
    req.workspace = ws;
    return next();
  });

  // Workspace Auth & Retention
  router.post(
    '/auth/workspace',
    rateLimiter,
    asyncHandler(async (req, res) => {
      const parsed = WorkspaceCreateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid workspace request.' });
      }
      const created = await auth.createWorkspace({ label: parsed.data.label });
      return res.status(201).json(created);
    })
  );

  router.get('/auth/me', requireWorkspace, (req, res) => {
    return res.json({ workspace: req.workspace });
  });

  router.patch(
    '/auth/retention',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = RetentionUpdateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid retention days.' });
      }
      const workspace = await auth.updateRetention(req.workspace.id, parsed.data.retentionDays);
      return res.json({ workspace });
    })
  );

  router.post(
    '/auth/prune',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const result = await auth.pruneExpiredData(req.workspace.id);
      return res.json(result);
    })
  );

  // Event Ingestion
  router.post(
    '/events/ingest',
    rateLimiter,
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = IngestEventSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid event payload.' });
      }

      const resIngest = await ingestion.ingestEvent(req.workspace.id, parsed.data);
      if (!resIngest.ok) {
        return res.status(resIngest.status || 400).json({ error: resIngest.error });
      }
      if (resIngest.duplicate) {
        return res.status(200).json(resIngest);
      }

      // Trigger immediate non-blocking worker cycle when embedded SQLite worker is active
      setImmediate(() => {
        worker.processDueJobs().catch(() => {});
      });

      return res.status(202).json(resIngest);
    })
  );

  router.post(
    '/events/webhook/:sourceId',
    rateLimiter,
    asyncHandler(async (req, res) => {
      const secret = req.headers?.['x-webhook-secret'];
      const sourceRow = await ingestion.verifyWebhookSource(req.params.sourceId, secret);
      if (!sourceRow) {
        return res.status(401).json({ error: 'Invalid webhook source or secret.' });
      }
      const parsed = IngestEventSchema.safeParse({
        ...(req.body || {}),
        sourceId: sourceRow.id,
        sourceType: 'webhook_feed',
      });
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid webhook payload.' });
      }
      const resIngest = await ingestion.ingestEvent(sourceRow.user_id, parsed.data);
      if (!resIngest.ok) {
        return res.status(resIngest.status || 400).json({ error: resIngest.error });
      }
      if (!resIngest.duplicate) {
        setImmediate(() => {
          worker.processDueJobs().catch(() => {});
        });
      }
      return res.status(resIngest.duplicate ? 200 : 202).json(resIngest);
    })
  );

  router.get(
    '/events',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json({ events: await ingestion.listEvents(req.workspace.id, req.query.limit) });
    })
  );

  // Connected Integrations
  router.get(
    '/integrations',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json({
        catalog: Object.values(SUPPORTED_SOURCE_DEFINITIONS),
        sources: await ingestion.listSources(req.workspace.id),
      });
    })
  );

  router.post(
    '/integrations',
    rateLimiter,
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = SourceConnectSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid source payload.' });
      }
      try {
        const result = await ingestion.connectSource(req.workspace.id, parsed.data);
        return res.status(201).json(result);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    })
  );

  router.patch(
    '/integrations/:id/status',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = SourceStatusUpdateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid status.' });
      }
      const updated = await ingestion.updateSourceStatus(
        req.workspace.id,
        req.params.id,
        parsed.data.status
      );
      if (!updated) {
        return res.status(404).json({ error: 'Integration source not found.' });
      }
      return res.json({ source: updated });
    })
  );

  // Automation Settings & Control Center
  router.get(
    '/automation/settings',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json({ settings: await notifier.getSettings(req.workspace.id) });
    })
  );

  router.patch(
    '/automation/settings',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = AutomationSettingsPatchSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings.' });
      }

      const colMap = {
        monitoringEnabled: ['monitoring_enabled', (v) => (v ? 1 : 0)],
        scheduleIntervalSec: ['schedule_interval_sec', (v) => Number(v)],
        riskThreshold: ['risk_threshold', (v) => v],
        autoExecuteLowRisk: ['auto_execute_low_risk', (v) => (v ? 1 : 0)],
        requireApprovalSensitive: ['require_approval_sensitive', (v) => (v ? 1 : 0)],
        notifyHighPriority: ['notify_high_priority', (v) => (v ? 1 : 0)],
        notifyCompletion: ['notify_completion', (v) => (v ? 1 : 0)],
        notifyApproval: ['notify_approval', (v) => (v ? 1 : 0)],
        notifyIntegrationDisconnect: ['notify_integration_disconnect', (v) => (v ? 1 : 0)],
        notifyJobFailure: ['notify_job_failure', (v) => (v ? 1 : 0)],
        emailNotificationsEnabled: ['email_notifications_enabled', (v) => (v ? 1 : 0)],
      };

      const sets = [];
      const vals = [];
      for (const [key, val] of Object.entries(parsed.data)) {
        if (val !== undefined && colMap[key]) {
          const [col, transform] = colMap[key];
          sets.push(`${col} = ?`);
          vals.push(transform(val));
        }
      }

      if (sets.length > 0) {
        sets.push('updated_at = ?');
        vals.push(new Date().toISOString(), req.workspace.id);
        await activeDb.withTransaction(async (tx) => {
          await tx.run(`UPDATE automation_settings SET ${sets.join(', ')} WHERE user_id = ?`, vals);
          await auth.recordAudit(
            req.workspace.id,
            {
              actor: 'user',
              action: 'automation_settings_updated',
              targetType: 'automation_settings',
              targetId: req.workspace.id,
              outcome: 'success',
              details: parsed.data,
            },
            tx
          );
        });
      }

      return res.json({ settings: await notifier.getSettings(req.workspace.id) });
    })
  );

  router.post(
    '/automation/tick',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const enqueued = await worker.runScheduledMonitoringTick();
      if (enqueued > 0) {
        await worker.processDueJobs();
      }
      return res.json({ enqueued, settings: await notifier.getSettings(req.workspace.id) });
    })
  );

  router.get('/automation/jobs', requireWorkspace, asyncHandler(async (req, res) => {
    const jobs = await worker.listJobs(req.workspace.id, req.query.limit);
    return res.json({ jobs });
  }));

  router.post(
    '/automation/jobs/:id/retry',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const result = await worker.retryDeadLetterJob(req.workspace.id, req.params.id);
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      setImmediate(() => {
        worker.processDueJobs().catch(() => {});
      });
      return res.json(result);
    })
  );

  // Investigations & Threat Intelligence
  router.get(
    '/investigations',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const rawRows = await activeDb.all(
        `SELECT id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, created_at, completed_at
         FROM investigations WHERE user_id = ? ORDER BY created_at DESC LIMIT 60`,
        [req.workspace.id]
      );
      const rows = rawRows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        scanId: r.scan_id,
        sourceType: r.source_type,
        status: r.status,
        threatStatus: r.threat_status,
        concernLevel: r.concern_level,
        riskClassification: r.risk_classification,
        confidenceScore: r.confidence_score,
        falsePositiveProbability: r.false_positive_probability,
        evidenceQuality: r.evidence_quality,
        summary: r.summary,
        findings: JSON.parse(r.findings_json || '[]'),
        createdAt: r.created_at,
        completedAt: r.completed_at,
      }));
      return res.json({ investigations: rows });
    })
  );

  router.get(
    '/investigations/:id',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const row = await activeDb.get(
        `SELECT * FROM investigations WHERE user_id = ? AND id = ?`,
        [req.workspace.id, req.params.id]
      );
      if (!row) {
        return res.status(404).json({ error: 'Investigation not found.' });
      }
      const policy = await activeDb.get(
        `SELECT * FROM policy_decisions WHERE user_id = ? AND investigation_id = ?`,
        [req.workspace.id, row.id]
      );
      const actionRows = await activeDb.all(
        `SELECT * FROM action_executions WHERE user_id = ? AND investigation_id = ? ORDER BY created_at DESC`,
        [req.workspace.id, row.id]
      );
      const actions = actionRows.map((a) => ({
        ...a,
        details: JSON.parse(a.details_json || '{}'),
        result: a.result_json ? JSON.parse(a.result_json) : null,
      }));

      return res.json({
        investigation: {
          id: row.id,
          eventId: row.event_id,
          scanId: row.scan_id,
          sourceType: row.source_type,
          status: row.status,
          threatStatus: row.threat_status,
          concernLevel: row.concern_level,
          riskClassification: row.risk_classification,
          confidenceScore: row.confidence_score,
          falsePositiveProbability: row.false_positive_probability,
          evidenceQuality: row.evidence_quality,
          summary: row.summary,
          findings: JSON.parse(row.findings_json || '[]'),
          job: JSON.parse(row.report_json || 'null'),
          createdAt: row.created_at,
          completedAt: row.completed_at,
        },
        policyDecision: policy
          ? {
              ...policy,
              requiresApproval: Boolean(policy.requires_approval),
              evaluatedRules: JSON.parse(policy.evaluated_rules_json || '[]'),
              proposedActions: JSON.parse(policy.proposed_actions_json || '[]'),
            }
          : null,
        actions,
      });
    })
  );

  router.patch(
    '/investigations/:id/threat-status',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = ThreatStatusUpdateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid threat status.' });
      }
      const updated = await activeDb.withTransaction(async (tx) => {
        const resUpd = await tx.run(
          `UPDATE investigations SET threat_status = ? WHERE user_id = ? AND id = ?`,
          [parsed.data.threatStatus, req.workspace.id, req.params.id]
        );
        if (!resUpd.changes) {
          return false;
        }
        await auth.recordAudit(
          req.workspace.id,
          {
            actor: 'user',
            action: 'threat_status_updated',
            targetType: 'investigation',
            targetId: req.params.id,
            outcome: 'success',
            details: { threatStatus: parsed.data.threatStatus },
          },
          tx
        );
        return true;
      });
      if (!updated) {
        return res.status(404).json({ error: 'Investigation not found.' });
      }
      return res.json({ id: req.params.id, threatStatus: parsed.data.threatStatus });
    })
  );

  // Automated Actions & Approvals
  router.get(
    '/automation/actions',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const rawRows = await activeDb.all(
        `SELECT * FROM action_executions WHERE user_id = ? ORDER BY created_at DESC LIMIT 60`,
        [req.workspace.id]
      );
      const rows = rawRows.map((r) => ({
        id: r.id,
        investigationId: r.investigation_id,
        policyDecisionId: r.policy_decision_id,
        actionType: r.action_type,
        status: r.status,
        authorizationStatus: r.authorization_status,
        reversibility: r.reversibility,
        executedBy: r.executed_by,
        details: JSON.parse(r.details_json || '{}'),
        result: r.result_json ? JSON.parse(r.result_json) : null,
        createdAt: r.created_at,
        executedAt: r.executed_at,
      }));
      return res.json({ actions: rows });
    })
  );

  router.get(
    '/automation/approvals',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const rawRows = await activeDb.all(
        `SELECT * FROM approvals WHERE user_id = ? ORDER BY created_at DESC LIMIT 60`,
        [req.workspace.id]
      );
      const rows = rawRows.map((r) => ({
        id: r.id,
        actionExecutionId: r.action_execution_id,
        investigationId: r.investigation_id,
        actionType: r.action_type,
        riskClassification: r.risk_classification,
        reason: r.reason,
        status: r.status,
        decisionNote: r.decision_note,
        createdAt: r.created_at,
        decidedAt: r.decided_at,
      }));
      return res.json({ approvals: rows });
    })
  );

  router.post(
    '/automation/approvals/:id/decide',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const parsed = ApprovalDecisionSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: parsed.error.issues[0]?.message || 'Invalid approval decision.' });
      }
      const result = await executor.decideApproval(req.workspace.id, req.params.id, parsed.data);
      if (!result.ok) {
        return res.status(404).json({ error: result.error });
      }
      return res.json(result);
    })
  );

  // Notifications & Audit Logs
  router.get(
    '/notifications',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json(
        await notifier.list(req.workspace.id, {
          unreadOnly: req.query.unreadOnly === 'true',
          limit: req.query.limit,
        })
      );
    })
  );

  router.post(
    '/notifications/:id/read',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const updated = await notifier.markRead(req.workspace.id, req.params.id);
      if (!updated) return res.status(404).json({ error: 'Notification not found.' });
      return res.json({ read: true });
    })
  );

  router.post(
    '/notifications/read-all',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const count = await notifier.markAllRead(req.workspace.id);
      return res.json({ markedRead: count });
    })
  );

  router.post(
    '/notifications/test-email',
    rateLimiter,
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const result = await notifier.sendTestEmail(req.workspace.id);
      return res.status(result.status || (result.ok ? 200 : 400)).json(result);
    })
  );

  router.post(
    '/notifications/deliveries/:id/retry',
    rateLimiter,
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const result = await notifier.retryDelivery(req.workspace.id, req.params.id);
      await auth.recordAudit(req.workspace.id, {
        actor: 'user',
        action: 'email_delivery_retried',
        targetType: 'notification_delivery',
        targetId: req.params.id,
        outcome: result.ok ? 'delivered' : 'failed',
        details: {
          status: result.delivery?.status || null,
          error: result.error || null,
        },
      });
      return res.status(result.status || (result.ok ? 200 : 400)).json(result);
    })
  );

  router.get(
    '/audit',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json({ logs: await auth.listAuditLogs(req.workspace.id, req.query.limit) });
    })
  );

  // Worker Health, Metrics, Integrity & Backups
  router.get(
    '/worker/health',
    asyncHandler(async (_req, res) => {
      const activeRuntime = runtimeDb || worker.runtimeDb;
      const workerHealth =
        activeRuntime && typeof activeRuntime.all !== 'function'
          ? {
              currentWorkerId: worker.workerId,
              role: worker.role,
              databaseDriver: activeRuntime.driver || worker.db?.driver || 'postgres',
              embeddedRunning: Boolean(worker.pollTimer || worker.schedulerTimer) && !worker.stopping,
              pollRunning: Boolean(worker.pollTimer) && !worker.stopping,
              schedulerRunning: Boolean(worker.schedulerTimer) && !worker.stopping,
              maxConcurrentInvestigations: worker.maxConcurrentInvestigations,
              staleWorkersCount: 0,
              staleWorkers: [],
              schedulerLocks: [],
              workers: [],
              provider: worker.geminiClient?.getStatus?.() || null,
            }
          : await worker.getWorkerHealth();
      const integrity =
        activeRuntime?.driver === 'postgres'
          ? await activeRuntime.checkIntegrity()
          : await maintenance.checkIntegrity();
      return res.json({
        status: integrity.ok ? 'ok' : 'degraded',
        ...workerHealth,
        integrity,
        timestamp: new Date().toISOString(),
      });
    })
  );

  router.get(
    '/metrics',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      return res.json({
        metrics: await maintenance.getMetrics(req.workspace.id, worker.geminiClient),
        integrity: await maintenance.checkIntegrity(),
      });
    })
  );

  router.post(
    '/system/backup',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      try {
        const result = await maintenance.createBackup();
        if (!result.ok) {
          return res.status(result.status || 400).json({ error: result.error, driver: result.driver });
        }
        await auth.recordAudit(req.workspace.id, {
          actor: 'user',
          action: 'database_backup_created',
          targetType: 'database',
          targetId: result.filename,
          outcome: 'success',
          details: result,
        });
        return res.json(result);
      } catch (err) {
        return res.status(500).json({ error: err?.message || 'Backup failed.' });
      }
    })
  );

  router.post(
    '/automation/actions/:id/retry',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const result = await executor.retryFailedAction(req.workspace.id, req.params.id);
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      return res.json(result);
    })
  );

  // Aggregated Dashboard Overview Snapshot
  router.get(
    '/automation/overview',
    requireWorkspace,
    asyncHandler(async (req, res) => {
      const userId = req.workspace.id;
      const [
        settings,
        sources,
        events,
        jobs,
        notifData,
        auditLogs,
        metrics,
        integrity,
        invRows,
        actionRows,
        approvalRows,
      ] = await Promise.all([
        notifier.getSettings(userId),
        ingestion.listSources(userId),
        ingestion.listEvents(userId, 25),
        worker.listJobs(userId, 25),
        notifier.list(userId, { limit: 25 }),
        auth.listAuditLogs(userId, 30),
        maintenance.getMetrics(userId, worker.geminiClient),
        maintenance.checkIntegrity(),
        activeDb.all(
          `SELECT id, event_id, scan_id, source_type, status, threat_status, concern_level, risk_classification, confidence_score, false_positive_probability, evidence_quality, summary, findings_json, created_at, completed_at
           FROM investigations WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
          [userId]
        ),
        activeDb.all(
          `SELECT * FROM action_executions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`,
          [userId]
        ),
        activeDb.all(
          `SELECT * FROM approvals WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`,
          [userId]
        ),
      ]);

      const workerHealth = await worker.getWorkerHealth();

      const investigations = invRows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        scanId: r.scan_id,
        sourceType: r.source_type,
        status: r.status,
        threatStatus: r.threat_status,
        concernLevel: r.concern_level,
        riskClassification: r.risk_classification,
        confidenceScore: r.confidence_score,
        falsePositiveProbability: r.false_positive_probability,
        evidenceQuality: r.evidence_quality,
        summary: r.summary,
        findings: JSON.parse(r.findings_json || '[]'),
        createdAt: r.created_at,
        completedAt: r.completed_at,
      }));

      const actions = actionRows.map((r) => ({
        id: r.id,
        investigationId: r.investigation_id,
        actionType: r.action_type,
        status: r.status,
        authorizationStatus: r.authorization_status,
        reversibility: r.reversibility,
        executedBy: r.executed_by,
        details: JSON.parse(r.details_json || '{}'),
        result: r.result_json ? JSON.parse(r.result_json) : null,
        createdAt: r.created_at,
        executedAt: r.executed_at,
      }));

      const approvals = approvalRows.map((r) => ({
        id: r.id,
        actionExecutionId: r.action_execution_id,
        investigationId: r.investigation_id,
        actionType: r.action_type,
        riskClassification: r.risk_classification,
        reason: r.reason,
        status: r.status,
        decisionNote: r.decision_note,
        createdAt: r.created_at,
        decidedAt: r.decided_at,
      }));

      return res.json({
        workspace: req.workspace,
        settings,
        catalog: Object.values(SUPPORTED_SOURCE_DEFINITIONS),
        sources,
        events,
        jobs,
        investigations,
        actions,
        approvals,
        notifications: notifData.notifications,
        unreadNotifications: notifData.unreadCount,
        deliverySummary: notifData.deliverySummary,
        deliveries: notifData.deliveries || [],
        emailProvider: notifData.emailProvider,
        metrics,
        workerHealth,
        integrity,
        auditLogs,
      });
    })
  );

  // Live SSE stream for automated events, jobs, approvals & notifications
  router.get('/automation/stream', requireWorkspace, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({
      type: 'connected',
      timestamp: new Date().toISOString(),
      payload: { workspaceId: req.workspace.id },
    });

    const unsubscribe = automationBus.subscribeUser(req.workspace.id, (evt) => {
      send(evt);
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}
