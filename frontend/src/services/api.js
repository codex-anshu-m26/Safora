/**
 * Normalizes an API base URL by stripping trailing slashes and any trailing /api segment
 * so callers appending `/api/...` never produce `/api/api/...`.
 */
export function normalizeApiBase(
  rawBase = typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_API_BASE_URL : undefined
) {
  return String(rawBase || 'http://localhost:3001')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api$/i, '');
}

export function buildApiUrl(path, rawBase) {
  const normalizedPath = String(path || '').startsWith('/') ? path : `/${path}`;
  return `${normalizeApiBase(rawBase)}${normalizedPath}`;
}

const API_BASE = normalizeApiBase();

export async function fetchHealth() {
  const res = await fetch(`${API_BASE}/api/health`);
  if (!res.ok) {
    throw new Error(`Health check failed (${res.status})`);
  }
  return res.json();
}

export async function startAnalysis({ message, demoMode = false, simulateToolFailure = false }) {
  const res = await fetch(`${API_BASE}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, demoMode, simulateToolFailure }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.code = data.code || null;
    err.job = data.job || null;
    throw err;
  }
  return data;
}

export async function fetchJobStatus(jobId, accessToken) {
  const res = await fetch(`${API_BASE}/api/analyze/${encodeURIComponent(jobId)}`, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch scan status (${res.status})`);
  }
  return res.json();
}

export function streamJobUpdates(jobId, accessToken, onSnapshot, onError) {
  const url = `${API_BASE}/api/analyze/${encodeURIComponent(jobId)}/stream`;
  const controller = new AbortController();

  (async () => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`Stream request failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';

        for (const evt of events) {
          const dataLines = evt
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());

          if (dataLines.length === 0) continue;
          const snapshot = JSON.parse(dataLines.join('\n'));
          onSnapshot(snapshot);
          if (snapshot.status === 'completed' || snapshot.status === 'failed') {
            controller.abort();
            return;
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        onError?.(err);
      }
    }
  })();

  return () => controller.abort();
}
