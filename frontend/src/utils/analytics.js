const CONCERN_ORDER = ['HIGH CONCERN', 'CAUTION', 'LOW CONCERN', 'INCONCLUSIVE'];

export function filterScans(history = [], { dateRange = 'all', concernFilter = 'ALL' } = {}, nowMs = Date.now()) {
  const rangeMsMap = {
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };
  const maxAgeMs = rangeMsMap[dateRange] ?? null;

  return (Array.isArray(history) ? history : []).filter((item) => {
    if (!item) return false;
    if (concernFilter !== 'ALL' && item.concernLevel !== concernFilter) {
      return false;
    }
    if (maxAgeMs !== null) {
      const ts = new Date(item.savedAt || item.createdAt || 0).getTime();
      if (!Number.isFinite(ts) || nowMs - ts > maxAgeMs) {
        return false;
      }
    }
    return true;
  });
}

export function computeKpis(scans = []) {
  const counts = {
    total: scans.length,
    high: 0,
    caution: 0,
    low: 0,
    inconclusive: 0,
  };

  for (const s of scans) {
    if (s.concernLevel === 'HIGH CONCERN') counts.high++;
    else if (s.concernLevel === 'CAUTION') counts.caution++;
    else if (s.concernLevel === 'LOW CONCERN') counts.low++;
    else counts.inconclusive++;
  }

  return counts;
}

export function computeConcernDistribution(scans = []) {
  const counts = {
    'HIGH CONCERN': 0,
    CAUTION: 0,
    'LOW CONCERN': 0,
    INCONCLUSIVE: 0,
  };

  for (const s of scans) {
    const key = CONCERN_ORDER.includes(s.concernLevel) ? s.concernLevel : 'INCONCLUSIVE';
    counts[key]++;
  }

  const total = scans.length;
  return CONCERN_ORDER.map((level) => ({
    level,
    count: counts[level],
    percentage: total > 0 ? Math.round((counts[level] / total) * 100) : 0,
  }));
}

export function computeWarningSignalStats(scans = [], limit = 6) {
  const map = new Map();

  for (const scan of scans) {
    const signals = scan?.job?.finalReport?.warningSignals || [];
    for (const sig of signals) {
      const name = sig?.name?.trim();
      if (!name) continue;
      const existing = map.get(name) || {
        name,
        count: 0,
        high: 0,
        medium: 0,
        low: 0,
      };
      existing.count++;
      if (sig.severity === 'high') existing.high++;
      else if (sig.severity === 'medium') existing.medium++;
      else existing.low++;
      map.set(name, existing);
    }
  }

  return [...map.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function computeActivityTrend(scans = []) {
  if (!scans.length) return [];

  const parsed = scans
    .map((s) => ({
      scan: s,
      ts: new Date(s.savedAt || s.createdAt || 0).getTime(),
    }))
    .filter((entry) => Number.isFinite(entry.ts) && entry.ts > 0)
    .sort((a, b) => a.ts - b.ts);

  if (!parsed.length) return [];

  const dayKeys = new Set(
    parsed.map((p) => {
      const d = new Date(p.ts);
      return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    })
  );

  const sameDayOnly = dayKeys.size === 1;
  const buckets = new Map();

  for (const { ts, scan } of parsed) {
    const d = new Date(ts);
    const key = sameDayOnly
      ? `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${String(d.getHours()).padStart(2, '0')}`
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
          d.getDate()
        ).padStart(2, '0')}`;

    const label = sameDayOnly
      ? `${String(d.getHours()).padStart(2, '0')}:00`
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

    const existing = buckets.get(key) || {
      key,
      label,
      total: 0,
      highConcern: 0,
    };
    existing.total++;
    if (scan.concernLevel === 'HIGH CONCERN') existing.highConcern++;
    buckets.set(key, existing);
  }

  return [...buckets.values()];
}

export function computeMultiAgentStatus(history = [], activeJob = null) {
  const jobsById = new Map();

  for (const item of Array.isArray(history) ? history : []) {
    if (item?.job?.id) {
      jobsById.set(item.job.id, item.job);
    }
  }
  if (activeJob?.id) {
    jobsById.set(activeJob.id, activeJob);
  }

  const allJobs = [...jobsById.values()];
  const agentKeys = [
    { key: 'detective', label: 'Detective', role: 'Suspicious Message Investigator' },
    { key: 'evidence', label: 'Evidence', role: 'Independent Evidence Analyst' },
    { key: 'guardian', label: 'Guardian', role: 'Quality, Safety & Critique Reviewer' },
  ];

  return agentKeys.map(({ key, label, role }) => {
    let completed = 0;
    let failed = 0;
    let pendingOrRunning = 0;

    for (const job of allJobs) {
      const status = job?.agents?.[key]?.status;
      if (status === 'completed') completed++;
      else if (status === 'failed') failed++;
      else if (status === 'pending' || status === 'running') pendingOrRunning++;
    }

    const currentStatus = activeJob?.agents?.[key]?.status || 'idle';

    return {
      key,
      label,
      role,
      completed,
      failed,
      pending: pendingOrRunning,
      totalExecutions: completed + failed + pendingOrRunning,
      currentStatus,
    };
  });
}
