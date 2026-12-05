import { randomUUID } from 'node:crypto';
import { resolveAsyncDatabase } from '../db/databaseConfig.js';
import { workspaceAuthService } from './workspaceAuthService.js';
import { notificationService } from './notificationService.js';
import { automationBus } from './automationBus.js';

export const ALLOWLISTED_ACTIONS = Object.freeze([
  'record_finding',
  'create_report',
  'update_threat_status',
  'send_notification',
  'schedule_recheck',
  'quarantine_flag',
  'escalate_case',
]);

export class ResponseExecutor {
  constructor(db = null, auth = workspaceAuthService, notifier = notificationService) {
    this.db = resolveAsyncDatabase(db);
    this.auth = auth;
    this.notifier = notifier;
  }

  async executePolicyPlan({
    userId,
    investigation,
    policyDecisionId,
    policyResult,
    scheduleRecheckFn = null,
  }) {
    const results = [];

    for (const action of policyResult.proposedActions) {
      if (!ALLOWLISTED_ACTIONS.includes(action.actionType)) {
        await this.auth.recordAudit(userId, {
          actor: 'policy_engine',
          action: 'blocked_unallowlisted_action',
          targetType: 'investigation',
          targetId: investigation.id,
          outcome: 'denied',
          details: { actionType: action.actionType },
        });
        results.push({
          actionType: action.actionType,
          status: 'blocked_by_policy',
          error: 'Action is not allowlisted.',
        });
        continue;
      }

      const existingAction = await this.db.get(
        `SELECT id, status FROM action_executions
         WHERE user_id = ? AND investigation_id = ? AND action_type = ?
           AND status IN ('executed', 'pending_approval', 'rejected')
         LIMIT 1`,
        [userId, investigation.id, action.actionType]
      );
      if (existingAction) {
        await this.auth.recordAudit(userId, {
          actor: 'response_executor',
          action: 'duplicate_action_prevented',
          targetType: 'action_execution',
          targetId: existingAction.id,
          outcome: 'skipped',
          details: {
            investigationId: investigation.id,
            actionType: action.actionType,
            existingStatus: existingAction.status,
          },
        });
        results.push({
          actionId: existingAction.id,
          actionType: action.actionType,
          status: existingAction.status,
          duplicatePrevented: true,
        });
        continue;
      }

      const actionId = randomUUID();
      const now = new Date().toISOString();

      if (action.requiresApproval || !action.authorized) {
        const approvalId = randomUUID();
        await this.db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'pending_approval', 'requires_user_approval', ?, 'policy_engine', ?, NULL, ?, NULL)`,
            [
              actionId,
              userId,
              investigation.id,
              policyDecisionId,
              action.actionType,
              action.reversibility,
              JSON.stringify({ reason: action.reason }),
              now,
            ]
          );

          await tx.run(
            `INSERT INTO approvals
             (id, user_id, action_execution_id, investigation_id, action_type, risk_classification, reason, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
            [
              approvalId,
              userId,
              actionId,
              investigation.id,
              action.actionType,
              policyResult.riskClassification,
              action.reason,
              now,
            ]
          );

          await this.auth.recordAudit(
            userId,
            {
              actor: 'policy_engine',
              action: 'approval_requested',
              targetType: 'approval',
              targetId: approvalId,
              outcome: 'pending_approval',
              details: {
                actionType: action.actionType,
                riskClassification: policyResult.riskClassification,
              },
            },
            tx
          );
        });

        await this.notifier.createNotification(userId, {
          type: 'pending_approval',
          severity: policyResult.riskClassification === 'critical' ? 'critical' : 'warning',
          title: `Approval Required: ${action.actionType}`,
          message: `${action.reason} (Risk: ${policyResult.riskClassification.toUpperCase()})`,
          dedupKey: `approval:${investigation.id}:${action.actionType}`,
          relatedId: approvalId,
        });

        automationBus.emitUserEvent(userId, 'approval_required', {
          approvalId,
          actionId,
          actionType: action.actionType,
          investigationId: investigation.id,
        });

        results.push({ actionId, approvalId, actionType: action.actionType, status: 'pending_approval' });
        continue;
      }

      try {
        const execOutcome = await this._runSingleAction({
          userId,
          investigation,
          actionType: action.actionType,
          reason: action.reason,
          riskClassification: policyResult.riskClassification,
          scheduleRecheckFn,
        });

        await this.db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'executed', 'policy_authorized', ?, 'response_executor', ?, ?, ?, ?)`,
            [
              actionId,
              userId,
              investigation.id,
              policyDecisionId,
              action.actionType,
              action.reversibility,
              JSON.stringify({ reason: action.reason }),
              JSON.stringify(execOutcome),
              now,
              now,
            ]
          );

          await this.auth.recordAudit(
            userId,
            {
              actor: 'response_executor',
              action: `executed:${action.actionType}`,
              targetType: 'investigation',
              targetId: investigation.id,
              outcome: 'executed',
              details: execOutcome,
            },
            tx
          );
        });

        results.push({ actionId, actionType: action.actionType, status: 'executed', result: execOutcome });
      } catch (actErr) {
        const errMsg = actErr instanceof Error ? actErr.message : 'Action execution failed';
        await this.db.withTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'failed', 'policy_authorized', ?, 'response_executor', ?, ?, ?, NULL)`,
            [
              actionId,
              userId,
              investigation.id,
              policyDecisionId,
              action.actionType,
              action.reversibility,
              JSON.stringify({ reason: action.reason }),
              JSON.stringify({ error: errMsg }),
              now,
            ]
          );

          await this.auth.recordAudit(
            userId,
            {
              actor: 'response_executor',
              action: `failed:${action.actionType}`,
              targetType: 'investigation',
              targetId: investigation.id,
              outcome: 'failed',
              details: { error: errMsg },
            },
            tx
          );
        });

        results.push({ actionId, actionType: action.actionType, status: 'failed', error: errMsg });
      }
    }

    return results;
  }

  async retryFailedAction(userId, actionId) {
    const row = await this.db.get(
      `SELECT * FROM action_executions WHERE user_id = ? AND id = ?`,
      [userId, actionId]
    );
    if (!row) return { ok: false, error: 'Action execution not found.' };
    if (row.status !== 'failed') {
      return { ok: false, error: `Only failed actions can be retried (current: ${row.status}).` };
    }
    if (!ALLOWLISTED_ACTIONS.includes(row.action_type)) {
      return { ok: false, error: 'Action is not allowlisted.' };
    }

    const inv = await this.db.get(
      `SELECT * FROM investigations WHERE user_id = ? AND id = ?`,
      [userId, row.investigation_id]
    );
    const details = JSON.parse(row.details_json || '{}');
    const now = new Date().toISOString();

    let execOutcome;
    try {
      execOutcome = await this._runSingleAction({
        userId,
        investigation: inv || { id: row.investigation_id },
        actionType: row.action_type,
        reason: details.reason || 'Retried failed action',
        riskClassification: inv?.risk_classification || 'medium',
        scheduleRecheckFn: null,
      });
    } catch (retryErr) {
      const errMsg = retryErr instanceof Error ? retryErr.message : 'Action retry failed';
      await this.db.withTransaction(async (tx) => {
        await tx.run(`UPDATE action_executions SET result_json = ? WHERE id = ?`, [
          JSON.stringify({ error: errMsg, failedAt: now }),
          actionId,
        ]);
        await this.auth.recordAudit(
          userId,
          {
            actor: 'user',
            action: `retry_failed:${row.action_type}`,
            targetType: 'action_execution',
            targetId: actionId,
            outcome: 'failed',
            details: { error: errMsg },
          },
          tx
        );
      });
      return { ok: false, actionId, error: errMsg };
    }

    await this.db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE action_executions SET status = 'executed', result_json = ?, executed_at = ? WHERE id = ?`,
        [JSON.stringify(execOutcome), now, actionId]
      );

      await this.auth.recordAudit(
        userId,
        {
          actor: 'user',
          action: `retried:${row.action_type}`,
          targetType: 'action_execution',
          targetId: actionId,
          outcome: 'executed',
          details: execOutcome,
        },
        tx
      );
    });

    return { ok: true, actionId, result: execOutcome };
  }

  async decideApproval(userId, approvalId, { decision, note = '' }) {
    const approval = await this.db.get(
      `SELECT * FROM approvals WHERE user_id = ? AND id = ?`,
      [userId, approvalId]
    );
    if (!approval) {
      return { ok: false, error: 'Approval request not found.' };
    }
    if (approval.status !== 'pending') {
      return { ok: false, error: `Approval already decided (${approval.status}).` };
    }

    const now = new Date().toISOString();
    const inv = await this.db.get(
      `SELECT * FROM investigations WHERE user_id = ? AND id = ?`,
      [userId, approval.investigation_id]
    );

    if (decision === 'reject') {
      const transitioned = await this.db.withTransaction(async (tx) => {
        const upd = await tx.run(
          `UPDATE approvals SET status = 'rejected', decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
          [note, now, approvalId]
        );
        if (!upd.changes) {
          return false;
        }
        await tx.run(
          `UPDATE action_executions SET status = 'rejected', authorization_status = 'user_rejected', executed_at = ? WHERE id = ?`,
          [now, approval.action_execution_id]
        );
        await this.auth.recordAudit(
          userId,
          {
            actor: 'user',
            action: `rejected:${approval.action_type}`,
            targetType: 'approval',
            targetId: approvalId,
            outcome: 'rejected',
            details: { note },
          },
          tx
        );
        return true;
      });

      if (!transitioned) {
        return { ok: false, error: 'Approval already decided concurrently.' };
      }

      automationBus.emitUserEvent(userId, 'approval_decided', {
        approvalId,
        decision: 'rejected',
      });

      return { ok: true, status: 'rejected', approvalId };
    }

    // Approved by user — atomically transition approval + execution + side effects inside transaction (external notif last)
    const execOutcome = await this.db.withTransaction(async (tx) => {
      const upd = await tx.run(
        `UPDATE approvals SET status = 'approved', decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
        [note, now, approvalId]
      );
      if (!upd.changes) {
        return null;
      }

      const outcome = await this._runSingleAction({
        userId,
        investigation: inv || { id: approval.investigation_id, concern_level: 'HIGH CONCERN' },
        actionType: approval.action_type,
        reason: approval.reason,
        riskClassification: approval.risk_classification,
        scheduleRecheckFn: null,
        tx,
      });

      await tx.run(
        `UPDATE action_executions SET status = 'executed', authorization_status = 'user_approved', executed_by = 'user_approved_executor', result_json = ?, executed_at = ? WHERE id = ?`,
        [JSON.stringify(outcome), now, approval.action_execution_id]
      );

      await this.auth.recordAudit(
        userId,
        {
          actor: 'user',
          action: `approved_and_executed:${approval.action_type}`,
          targetType: 'approval',
          targetId: approvalId,
          outcome: 'executed',
          details: { note, execOutcome: outcome },
        },
        tx
      );
      return outcome;
    });

    if (!execOutcome) {
      return { ok: false, error: 'Approval already decided concurrently.' };
    }

    automationBus.emitUserEvent(userId, 'approval_decided', {
      approvalId,
      decision: 'approved',
      execOutcome,
    });

    return { ok: true, status: 'approved', approvalId, result: execOutcome };
  }

  async _runSingleAction({
    userId,
    investigation,
    actionType,
    reason,
    riskClassification,
    scheduleRecheckFn,
    tx = null,
  }) {
    const dbTarget = tx || this.db;
    switch (actionType) {
      case 'record_finding':
        return { recorded: true, investigationId: investigation.id };
      case 'create_report':
        return { reportCreated: true, investigationId: investigation.id };
      case 'update_threat_status': {
        const nextStatus =
          riskClassification === 'critical' || riskClassification === 'high'
            ? 'monitoring'
            : riskClassification === 'medium'
            ? 'open'
            : 'mitigated';
        await dbTarget.run(
          `UPDATE investigations SET threat_status = ? WHERE user_id = ? AND id = ?`,
          [nextStatus, userId, investigation.id]
        );
        return { threatStatus: nextStatus };
      }
      case 'send_notification': {
        const isHigh = riskClassification === 'high' || riskClassification === 'critical';
        return this.notifier.createNotification(userId, {
          type: isHigh ? 'high_priority_threat' : 'investigation_complete',
          severity: isHigh ? riskClassification : 'info',
          title: isHigh
            ? `${riskClassification.toUpperCase()} Threat Detected`
            : 'Automated Investigation Complete',
          message: reason,
          dedupKey: `threat:${investigation.id}:${actionType}`,
          relatedId: investigation.id,
        });
      }
      case 'schedule_recheck': {
        if (typeof scheduleRecheckFn === 'function') {
          const recheckJob = await scheduleRecheckFn(userId, investigation);
          return { scheduled: true, jobId: recheckJob?.id || null };
        }
        return { scheduled: false, reason: 'scheduler_unavailable' };
      }
      case 'quarantine_flag': {
        await dbTarget.run(
          `UPDATE investigations SET threat_status = 'quarantined' WHERE user_id = ? AND id = ?`,
          [userId, investigation.id]
        );
        return { quarantined: true, threatStatus: 'quarantined' };
      }
      case 'escalate_case': {
        await dbTarget.run(
          `UPDATE investigations SET threat_status = 'escalated' WHERE user_id = ? AND id = ?`,
          [userId, investigation.id]
        );
        return { escalated: true, threatStatus: 'escalated' };
      }
      default:
        throw new Error(`Action ${actionType} is not allowlisted.`);
    }
  }
}

export const responseExecutor = new ResponseExecutor();
