import { z } from 'zod';

export const WorkspaceCreateSchema = z.object({
  label: z.string().trim().min(1).max(80).optional().default('SAFORA Workspace'),
});

export const RetentionUpdateSchema = z.object({
  retentionDays: z.number().int().min(1).max(365),
});

export const SourceConnectSchema = z.object({
  sourceType: z.enum([
    'url_watcher',
    'webhook_feed',
    'device_sync',
    'email_forwarding',
    'api_integration',
    'scheduled_url_check',
  ]),
  label: z.string().trim().min(1).max(80).optional(),
  scheduleIntervalSec: z.number().int().min(30).max(86400).optional(),
  config: z
    .object({
      targetUrl: z.string().trim().max(500).optional(),
    })
    .optional()
    .default({}),
});

export const SourceStatusUpdateSchema = z.object({
  status: z.enum(['connected', 'paused', 'disconnected']),
});

export const IngestEventSchema = z.object({
  sourceId: z.string().trim().uuid().optional().nullable(),
  sourceType: z
    .enum([
      'manual',
      'url_watcher',
      'webhook_feed',
      'device_sync',
      'email_forwarding',
      'api_integration',
      'scheduled_url_check',
    ])
    .optional()
    .default('manual'),
  eventType: z.enum(['text', 'url', 'upload', 'device_sync', 'scheduled_check']).optional().default('text'),
  content: z.string().max(4500).optional().default(''),
  url: z.string().trim().max(500).optional().nullable(),
  demoMode: z.boolean().optional().default(false),
  forceRescan: z.boolean().optional().default(false),
  forceFullInvestigation: z.boolean().optional().default(false),
});

export const AutomationSettingsPatchSchema = z.object({
  monitoringEnabled: z.boolean().optional(),
  scheduleIntervalSec: z.number().int().min(30).max(86400).optional(),
  riskThreshold: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  autoExecuteLowRisk: z.boolean().optional(),
  requireApprovalSensitive: z.boolean().optional(),
  notifyHighPriority: z.boolean().optional(),
  notifyCompletion: z.boolean().optional(),
  notifyApproval: z.boolean().optional(),
  notifyIntegrationDisconnect: z.boolean().optional(),
  notifyJobFailure: z.boolean().optional(),
  emailNotificationsEnabled: z.boolean().optional(),
});

export const ApprovalDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(300).optional().default(''),
});

export const ThreatStatusUpdateSchema = z.object({
  threatStatus: z.enum(['open', 'monitoring', 'mitigated', 'dismissed', 'quarantined', 'escalated']),
});
