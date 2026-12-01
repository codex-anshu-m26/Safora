const STORAGE_KEY = 'safora_scan_history_v1';
const MAX_HISTORY_ITEMS = 25;

export function loadScanHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveScanToHistory(job) {
  if (!job?.finalReport) return loadScanHistory();

  const existing = loadScanHistory().filter((item) => item.id !== job.id);
  // Data minimization: store truncated preview rather than full raw message unless needed, plus structured report
  const entry = {
    id: job.id,
    savedAt: new Date().toISOString(),
    createdAt: job.createdAt,
    concernLevel: job.finalReport.concernLevel,
    executionMode: job.mode,
    messagePreview:
      job.messagePreview?.length >= 120
        ? `${job.messagePreview}...`
        : job.messagePreview || '',
    incompleteAssessment: Boolean(job.finalReport.incompleteAssessment),
    job,
  };

  const next = [entry, ...existing].slice(0, MAX_HISTORY_ITEMS);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota errors gracefully
  }
  return next;
}

export function deleteScanFromHistory(scanId) {
  const next = loadScanHistory().filter((item) => item.id !== scanId);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function clearScanHistory() {
  localStorage.removeItem(STORAGE_KEY);
  return [];
}
