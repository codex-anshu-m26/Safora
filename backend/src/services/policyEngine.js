const RISK_RANK = { low: 1, medium: 2, high: 3, critical: 4 };

export function evaluatePolicy({
  job,
  finalReport,
  settings,
  connectedSources = [],
}) {
  const evaluatedRules = [];
  const warningSignals = finalReport?.warningSignals || [];
  const highSignals = warningSignals.filter((s) => s.severity === 'high');
  const mediumSignals = warningSignals.filter((s) => s.severity === 'medium');
  const concernLevel = finalReport?.concernLevel || 'INCONCLUSIVE';
  const incomplete = Boolean(finalReport?.incompleteAssessment);
  const aiUnavailable = Boolean(
    finalReport?.providerUnavailable ||
      finalReport?.confidenceNotComputed ||
      job?.mode === 'unavailable' ||
      job?.mode === 'deterministic_fallback'
  );
  const guardianApproved = finalReport?.guardianReview?.verdict === 'APPROVE';
  const toolSuccessCount = (job?.toolTraces || []).filter((t) => t.status === 'success').length;
  const excerptCount = (finalReport?.evidenceQuotes || []).length;

  // 1. Deterministic evidence quality assessment
  let evidenceQuality = 'low';
  if (!incomplete && !aiUnavailable && toolSuccessCount >= 2 && guardianApproved && excerptCount >= 1) {
    evidenceQuality = 'high';
  } else if (toolSuccessCount >= 1 && (excerptCount >= 1 || warningSignals.length === 0)) {
    evidenceQuality = aiUnavailable ? 'low' : 'medium';
  }
  evaluatedRules.push(`evidence_quality:${evidenceQuality}`);

  // 2. Deterministic confidence score (never invent AI confidence when AI was unavailable)
  let confidenceScore = 0;
  if (!aiUnavailable) {
    confidenceScore = 35;
    if (toolSuccessCount >= 2) confidenceScore += 25;
    else if (toolSuccessCount === 1) confidenceScore += 12;
    if (guardianApproved) confidenceScore += 20;
    if (excerptCount > 0 || concernLevel === 'LOW CONCERN') confidenceScore += 15;
    if (incomplete) confidenceScore -= 20;
    confidenceScore = Math.max(10, Math.min(95, confidenceScore));
  }
  evaluatedRules.push(
    aiUnavailable ? 'deterministic_confidence:not_computed_ai_unavailable' : `deterministic_confidence:${confidenceScore}`
  );

  // 3. False-positive probability
  let falsePositiveProbability = 'medium';
  if (concernLevel === 'INCONCLUSIVE' || incomplete || (highSignals.length === 0 && mediumSignals.length <= 1)) {
    falsePositiveProbability = concernLevel === 'LOW CONCERN' && evidenceQuality !== 'low' ? 'low' : 'high';
  } else if (highSignals.length >= 2 && evidenceQuality === 'high') {
    falsePositiveProbability = 'low';
  }
  evaluatedRules.push(`false_positive_prob:${falsePositiveProbability}`);

  // 4. Deterministic Risk Classification: low | medium | high | critical
  const hasCredOrOtp = warningSignals.some((s) =>
    /otp|password|credential|sensitive/i.test(s.name || '')
  );
  const hasPaymentAndUrgency =
    warningSignals.some((s) => /payment|fee/i.test(s.name || '')) &&
    warningSignals.some((s) => /urgency|pressure/i.test(s.name || ''));

  let riskClassification = 'low';
  if (
    concernLevel === 'HIGH CONCERN' &&
    highSignals.length >= 3 &&
    (hasCredOrOtp || hasPaymentAndUrgency) &&
    evidenceQuality === 'high'
  ) {
    riskClassification = 'critical';
  } else if (concernLevel === 'HIGH CONCERN' || highSignals.length >= 2) {
    riskClassification = 'high';
  } else if (concernLevel === 'CAUTION' || concernLevel === 'INCONCLUSIVE' || highSignals.length === 1) {
    riskClassification = 'medium';
  }
  evaluatedRules.push(`risk_classification:${riskClassification}`);

  // 5. Compare against user threshold & permissions
  const threshold = settings?.riskThreshold || 'medium';
  const meetsThreshold = RISK_RANK[riskClassification] >= (RISK_RANK[threshold] || 2);
  const autoExecuteLow = settings?.autoExecuteLowRisk !== false;
  const requireApprovalSensitive =
    settings?.requireApprovalSensitive !== false || incomplete || aiUnavailable;
  const hasConnectedSources = connectedSources.some((s) => s.status === 'connected');

  evaluatedRules.push(`user_threshold:${threshold}:meets=${meetsThreshold}`);
  evaluatedRules.push(`connected_sources:${hasConnectedSources}`);

  // 6. Propose deterministic allowlisted actions
  const proposedActions = [
    {
      actionType: 'record_finding',
      reversibility: 'reversible',
      sensitive: false,
      requiresApproval: false,
      authorized: true,
      reason: 'Persist verified findings into workspace investigation records.',
    },
    {
      actionType: 'create_report',
      reversibility: 'reversible',
      sensitive: false,
      requiresApproval: false,
      authorized: true,
      reason: 'Generate auditable final safety report.',
    },
    {
      actionType: 'update_threat_status',
      reversibility: 'reversible',
      sensitive: false,
      requiresApproval: false,
      authorized: autoExecuteLow,
      reason: 'Set investigation threat status based on deterministic risk classification.',
    },
  ];

  if (meetsThreshold) {
    proposedActions.push({
      actionType: 'send_notification',
      reversibility: 'reversible',
      sensitive: false,
      requiresApproval: false,
      authorized: true,
      reason: `Risk (${riskClassification}) meets configured alert threshold (${threshold}).`,
    });
  }

  if (concernLevel === 'INCONCLUSIVE' || incomplete) {
    proposedActions.push({
      actionType: 'schedule_recheck',
      reversibility: 'reversible',
      sensitive: false,
      requiresApproval: false,
      authorized: autoExecuteLow,
      reason: 'Incomplete or inconclusive evidence; schedule automated follow-up recheck.',
    });
  }

  if (riskClassification === 'high' || riskClassification === 'critical') {
    proposedActions.push({
      actionType: 'quarantine_flag',
      reversibility: 'reversible',
      sensitive: true,
      requiresApproval: requireApprovalSensitive,
      authorized: !requireApprovalSensitive,
      reason: 'Flag event and source item as quarantined threat pending user review.',
    });
  }

  if (riskClassification === 'critical' || (incomplete && highSignals.length >= 1)) {
    proposedActions.push({
      actionType: 'escalate_case',
      reversibility: 'irreversible',
      sensitive: true,
      requiresApproval: true, // Irreversible/escalation always requires explicit human approval
      authorized: false,
      reason: 'Escalate critical or high-risk incomplete threat for human security review.',
    });
  }

  // Overall policy decision
  let decision = 'allow';
  if (proposedActions.some((a) => a.requiresApproval)) {
    decision = 'require_approval';
  } else if (concernLevel === 'INCONCLUSIVE' && incomplete) {
    decision = 'escalate';
  }

  return {
    riskClassification,
    evidenceQuality,
    confidenceScore,
    falsePositiveProbability,
    requiresApproval: proposedActions.some((a) => a.requiresApproval),
    decision,
    evaluatedRules,
    proposedActions,
  };
}
