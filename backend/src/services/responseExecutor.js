import { randomUUID } from 'node:crypto';
import { defaultDb } from '../db/database.js';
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
  constructor(db = defaultDb, auth = workspaceAuthService, notifier = notificationService) {
    this.db = db;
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
        this.auth.recordAudit(userId, {
          actor: 'policy_engine',
          action: 'blocked_unallowlisted_action',
          targetType: 'investigation',
          targetId: investigation.id,
          outcome: 'denied',
          details: { actionType: action.actionType },
        });
        continue;
      }

      const actionId = randomUUID();
      const now = new Date().toISOString();

      if (action.requiresApproval || !action.authorized) {
        this.db
          .prepare(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'pending_approval', 'requires_user_approval', ?, 'policy_engine', ?, NULL, ?, NULL)`
          )
          .run(
            actionId,
            userId,
            investigation.id,
            policyDecisionId,
            action.actionType,
            action.reversibility,
            JSON.stringify({ reason: action.reason }),
            now
          );

        const approvalId = randomUUID();
        this.db
          .prepare(
            `INSERT INTO approvals
             (id, user_id, action_execution_id, investigation_id, action_type, risk_classification, reason, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
          )
          .run(
            approvalId,
            userId,
            actionId,
            investigation.id,
            action.actionType,
            policyResult.riskClassification,
            action.reason,
            now
          );

        this.auth.recordAudit(userId, {
          actor: 'policy_engine',
          action: 'approval_requested',
          targetType: 'approval',
          targetId: approvalId,
          outcome: 'pending_approval',
          details: {
            actionType: action.actionType,
            riskClassification: policyResult.riskClassification,
          },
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

        this.db
          .prepare(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'executed', 'policy_authorized', ?, 'response_executor', ?, ?, ?, ?)`
          )
          .run(
            actionId,
            userId,
            investigation.id,
            policyDecisionId,
            action.actionType,
            action.reversibility,
            JSON.stringify({ reason: action.reason }),
            JSON.stringify(execOutcome),
            now,
            now
          );

        this.auth.recordAudit(userId, {
          actor: 'response_executor',
          action: `executed:${action.actionType}`,
          targetType: 'investigation',
          targetId: investigation.id,
          outcome: 'executed',
          details: execOutcome,
        });

        results.push({ actionId, actionType: action.actionType, status: 'executed', result: execOutcome });
      } catch (actErr) {
        const errMsg = actErr instanceof Error ? actErr.message : 'Action execution failed';
        this.db
          .prepare(
            `INSERT INTO action_executions
             (id, user_id, investigation_id, policy_decision_id, action_type, status, authorization_status, reversibility, executed_by, details_json, result_json, created_at, executed_at)
             VALUES (?, ?, ?, ?, ?, 'failed', 'policy_authorized', ?, 'response_executor', ?, ?, ?, NULL)`
          )
          .run(
            actionId,
            userId,
            investigation.id,
            policyDecisionId,
            action.actionType,
            action.reversibility,
            JSON.stringify({ reason: action.reason }),
            JSON.stringify({ error: errMsg }),
            now
          );

        this.auth.recordAudit(userId, {
          actor: 'response_executor',
          action: `failed:${action.actionType}`,
          targetType: 'investigation',
          targetId: investigation.id,
          outcome: 'failed',
          details: { error: errMsg },
        });

        results.push({ actionId, actionType: action.actionType, status: 'failed', error: errMsg });
      }
    }

    return results;
  }

  async retryFailedAction(userId, actionId) {
    const row = this.db
      .prepare(`SELECT * FROM action_executions WHERE user_id = ? AND id = ?`)
      .get(userId, actionId);
    if (!row) return { ok: false, error: 'Action execution not found.' };
    if (row.status !== 'failed') {
      return { ok: false, error: `Only failed actions can be retried (current: ${row.status}).` };
    }
    if (!ALLOWLISTED_ACTIONS.includes(row.action_type)) {
      return { ok: false, error: 'Action is not allowlisted.' };
    }

    const inv = this.db
      .prepare(`SELECT * FROM investigations WHERE user_id = ? AND id = ?`)
      .get(userId, row.investigation_id);
    const details = JSON.parse(row.details_json || '{}');
    const now = new Date().toISOString();

    const execOutcome = await this._runSingleAction({
      userId,
      investigation: inv || { id: row.investigation_id },
      actionType: row.action_type,
      reason: details.reason || 'Retried failed action',
      riskClassification: inv?.risk_classification || 'medium',
      scheduleRecheckFn: null,
    });

    this.db
      .prepare(
        `UPDATE action_executions SET status = 'executed', result_json = ?, executed_at = ? WHERE id = ?`
      )
      .run(JSON.stringify(execOutcome), now, actionId);

    this.auth.recordAudit(userId, {
      actor: 'user',
      action: `retried:${row.action_type}`,
      targetType: 'action_execution',
      targetId: actionId,
      outcome: 'executed',
      details: execOutcome,
    });

    return { ok: true, actionId, result: execOutcome };
  }

  async decideApproval(userId, approvalId, { decision, note = '' }) {
    const approval = this.db
      .prepare(`SELECT * FROM approvals WHERE user_id = ? AND id = ?`)
      .get(userId, approvalId);
    if (!approval) {
      return { ok: false, error: 'Approval request not found.' };
    }
    if (approval.status !== 'pending') {
      return { ok: false, error: `Approval already decided (${approval.status}).` };
    }

    const now = new Date().toISOString();
    const inv = this.db
      .prepare(`SELECT * FROM investigations WHERE user_id = ? AND id = ?`)
      .get(userId, approval.investigation_id);

    if (decision === 'reject') {
      this.db
        .prepare(
          `UPDATE approvals SET status = 'rejected', decision_note = ?, decided_at = ? WHERE id = ?`
        )
        .run(note, now, approvalId);
      this.db
        .prepare(
          `UPDATE action_executions SET status = 'rejected', authorization_status = 'user_rejected', executed_at = ? WHERE id = ?`
        )
        .run(now, approval.action_execution_id);

      this.auth.recordAudit(userId, {
        actor: 'user',
        action: `rejected:${approval.action_type}`,
        targetType: 'approval',
        targetId: approvalId,
        outcome: 'rejected',
        details: { note },
      });

      automationBus.emitUserEvent(userId, 'approval_decided', {
        approvalId,
        decision: 'rejected',
      });

      return { ok: true, status: 'rejected', approvalId };
    }

    // Approved by user — execute the allowlisted action now
    const execOutcome = await this._runSingleAction({
      userId,
      investigation: inv || { id: approval.investigation_id, concern_level: 'HIGH CONCERN' },
      actionType: approval.action_type,
      reason: approval.reason,
      riskClassification: approval.risk_classification,
      scheduleRecheckFn: null,
    });

    this.db
      .prepare(
        `UPDATE approvals SET status = 'approved', decision_note = ?, decided_at = ? WHERE id = ?`
      )
      .run(note, now, approvalId);
    this.db
      .prepare(
        `UPDATE action_executions SET status = 'executed', authorization_status = 'user_approved', executed_by = 'user_approved_executor', result_json = ?, executed_at = ? WHERE id = ?`
      )
      .run(JSON.stringify(execOutcome), now, approval.action_execution_id);

    this.auth.recordAudit(userId, {
      actor: 'user',
      action: `approved_and_executed:${approval.action_type}`,
      targetType: 'approval',
      targetId: approvalId,
      outcome: 'executed',
      details: { note, execOutcome },
    });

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
  }) {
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
        this.db
          .prepare(`UPDATE investigations SET threat_status = ? WHERE user_id = ? AND id = ?`)
          .run(nextStatus, userId, investigation.id);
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
          const recheckJob = scheduleRecheckFn(userId, investigation);
          return { scheduled: true, jobId: recheckJob?.id || null };
        }
        return { scheduled: false, reason: 'scheduler_unavailable' };
      }
      case 'quarantine_flag': {
        this.db
          .prepare(`UPDATE investigations SET threat_status = 'quarantined' WHERE user_id = ? AND id = ?`)
          .run(userId, investigation.id);
        return { quarantined: true, threatStatus: 'quarantined' };
      }
      case 'escalate_case': {
        this.db
          .prepare(`UPDATE investigations SET threat_status = 'escalated' WHERE user_id = ? AND id = ?`)
          .run(userId, investigation.id);
        return { escalated: true, threatStatus: 'escalated' };
      }
      default:
        throw new Error(`Action ${actionType} is not allowlisted.`);
    }
  }
}

export const responseExecutor = new ResponseExecutor();
