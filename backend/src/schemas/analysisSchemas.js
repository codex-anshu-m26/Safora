import { z } from 'zod';

export const ConcernLevelEnum = z.enum([
  'LOW CONCERN',
  'CAUTION',
  'HIGH CONCERN',
  'INCONCLUSIVE',
]);

export const SeverityEnum = z.enum(['low', 'medium', 'high']);

export function preprocessMessage(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '') // Strip invisible zero-width chars
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ') // Strip ASCII control chars except \t and \n
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const ScanSourceEnum = z.enum([
  'web',
  'whatsapp',
  'telegram',
  'sms',
  'gmail',
  'notification',
]);

export const AnalyzeRequestSchema = z.object({
  message: z
    .string()
    .transform(preprocessMessage)
    .pipe(
      z
        .string()
        .min(5, 'Message must be at least 5 characters long.')
        .max(4000, 'Message must not exceed 4000 characters.')
    ),
  demoMode: z.boolean().optional().default(false),
  simulateToolFailure: z.boolean().optional().default(false),
  source: ScanSourceEnum.optional().default('web'),
  sourceApp: z.string().trim().max(80).optional(),
});

export const DevicePairRequestSchema = z.object({
  deviceLabel: z.string().trim().min(1).max(60).optional().default('SAFORA Companion'),
});

export const DeviceClaimRequestSchema = z.object({
  deviceId: z.string().trim().uuid('Valid deviceId UUID is required.'),
  claimCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/, 'Pairing code must match format XXXX-XXXX.'),
  deviceLabel: z.string().trim().min(1).max(60).optional(),
});

export const DetectiveSignalSchema = z.object({
  name: z.string().min(1),
  severity: SeverityEnum,
  excerpt: z.string().min(1),
  explanation: z.string().min(1),
});

export const DetectiveOutputSchema = z.object({
  summary: z.string().min(1),
  detectedSignals: z.array(DetectiveSignalSchema),
  supportingExcerpts: z.array(z.string()),
  preliminaryConcern: ConcernLevelEnum,
  explanation: z.string().min(1),
  missingContext: z.array(z.string()),
  uncertainty: z.array(z.string()),
});

export const EvidenceVerificationItemSchema = z.object({
  claim: z.string().min(1),
  status: z.enum(['supported', 'unsupported', 'inferred', 'unverifiable']),
  evidenceExcerpt: z.string().optional().default(''),
  note: z.string().min(1),
});

export const EvidenceOutputSchema = z.object({
  independentSummary: z.string().min(1),
  refinedConcern: ConcernLevelEnum,
  verifiedFindings: z.array(EvidenceVerificationItemSchema),
  directlyObserved: z.array(z.string()),
  inferred: z.array(z.string()),
  unverified: z.array(z.string()),
  overlookedSignals: z.array(z.string()),
  missingContext: z.array(z.string()),
  safetyGuidanceApplied: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      source: z.string(),
      relevance: z.string(),
    })
  ),
});

export const GuardianVerdictEnum = z.enum(['APPROVE', 'REQUEST_REVISION']);

export const GuardianOutputSchema = z.object({
  verdict: GuardianVerdictEnum,
  targetAgent: z.enum(['detective', 'evidence', 'none']).default('none'),
  critique: z.string().min(1),
  issuesFound: z.array(
    z.object({
      type: z.enum([
        'unsupported_accusation',
        'false_positive',
        'missed_signal',
        'contradiction',
        'weak_evidence',
        'overconfident_conclusion',
        'unsafe_advice',
        'missing_uncertainty',
      ]),
      detail: z.string().min(1),
    })
  ),
  requiredCorrections: z.array(z.string()),
  approvedConcernLevel: ConcernLevelEnum,
  safeNextSteps: z.array(z.string()).min(1),
});

export const ToolSignalResultSchema = z.object({
  signalName: z.string(),
  category: z.string(),
  detected: z.boolean(),
  severity: SeverityEnum,
  explanation: z.string(),
  supportingExcerpt: z.string().nullable(),
  limitations: z.string(),
});

export const AnalyzeSignalsOutputSchema = z.object({
  messageLength: z.number(),
  detectedCount: z.number(),
  detectedCategories: z.array(z.string()),
  signals: z.array(ToolSignalResultSchema),
  summaryNote: z.string(),
});

export const GuidanceRecordSchema = z.object({
  id: z.string(),
  category: z.string(),
  title: z.string(),
  guidance: z.string(),
  verificationSteps: z.array(z.string()),
  source: z.string(),
  matchedKeywords: z.array(z.string()),
});

export const LookupGuidanceOutputSchema = z.object({
  queriedCategories: z.array(z.string()),
  matchCount: z.number(),
  records: z.array(GuidanceRecordSchema),
});

export const ToolTraceSchema = z.object({
  id: z.string(),
  toolName: z.enum(['analyzeMessageSignals', 'lookupSafetyGuidance']),
  requestingAgent: z.string(),
  input: z.record(z.string(), z.any()),
  output: z.any().nullable(),
  status: z.enum(['success', 'failed']),
  durationMs: z.number(),
  timestamp: z.string(),
  error: z.string().nullable(),
});
