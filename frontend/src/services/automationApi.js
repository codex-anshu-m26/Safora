import { normalizeApiBase } from './api.js';

const API_BASE = normalizeApiBase();
const WORKSPACE_TOKEN_KEY = 'safora_workspace_token_v1';

export function getStoredWorkspaceToken() {
  return localStorage.getItem(WORKSPACE_TOKEN_KEY) || '';
}

export function setStoredWorkspaceToken(token) {
  if (token) localStorage.setItem(WORKSPACE_TOKEN_KEY, token);
  else localStorage.removeItem(WORKSPACE_TOKEN_KEY);
}

async function apiRequest(path, { method = 'GET', body = null, token = null } = {}) {
  const authToken = token || getStoredWorkspaceToken();
  const headers = {
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  };

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function ensureWorkspaceSession() {
  const existing = getStoredWorkspaceToken();
  if (existing) {
    try {
      const me = await apiRequest('/api/auth/me', { token: existing });
      return { token: existing, workspace: me.workspace };
    } catch {
      // Token expired or backend DB reset — create a fresh workspace cleanly
    }
  }
  const created = await apiRequest('/api/auth/workspace', {
    method: 'POST',
    body: { label: 'SAFORA Primary Workspace' },
    token: '',
  });
  setStoredWorkspaceToken(created.workspaceToken);
  return { token: created.workspaceToken, workspace: created.workspace };
}

export async function createNewWorkspace(label) {
  const created = await apiRequest('/api/auth/workspace', {
    method: 'POST',
    body: { label },
    token: '',
  });
  setStoredWorkspaceToken(created.workspaceToken);
  return created;
}

export const fetchAutomationOverview = () => apiRequest('/api/automation/overview');

export const ingestAutomationEvent = (payload) =>
  apiRequest('/api/events/ingest', { method: 'POST', body: payload });

export const connectIntegration = (payload) =>
  apiRequest('/api/integrations', { method: 'POST', body: payload });

export const updateIntegrationStatus = (id, status) =>
  apiRequest(`/api/integrations/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    body: { status },
  });

export const updateAutomationSettings = (patch) =>
  apiRequest('/api/automation/settings', { method: 'PATCH', body: patch });

export const triggerMonitoringTick = () =>
  apiRequest('/api/automation/tick', { method: 'POST' });

export const retryDeadLetterJob = (jobId) =>
  apiRequest(`/api/automation/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: 'POST',
  });

export const fetchInvestigationDetail = (id) =>
  apiRequest(`/api/investigations/${encodeURIComponent(id)}`);

export const updateThreatStatus = (id, threatStatus) =>
  apiRequest(`/api/investigations/${encodeURIComponent(id)}/threat-status`, {
    method: 'PATCH',
    body: { threatStatus },
  });

export const decideApproval = (approvalId, decision, note = '') =>
  apiRequest(`/api/automation/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: 'POST',
    body: { decision, note },
  });

export const markNotificationRead = (id) =>
  apiRequest(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });

export const markAllNotificationsRead = () =>
  apiRequest('/api/notifications/read-all', { method: 'POST' });

export const sendTestNotificationEmail = () =>
  apiRequest('/api/notifications/test-email', { method: 'POST' });

export const retryNotificationDelivery = (deliveryId) =>
  apiRequest(`/api/notifications/deliveries/${encodeURIComponent(deliveryId)}/retry`, {
    method: 'POST',
  });

export const updateRetentionDays = (retentionDays) =>
  apiRequest('/api/auth/retention', { method: 'PATCH', body: { retentionDays } });

export const pruneExpiredWorkspaceData = () =>
  apiRequest('/api/auth/prune', { method: 'POST' });

export const retryFailedAction = (actionId) =>
  apiRequest(`/api/automation/actions/${encodeURIComponent(actionId)}/retry`, {
    method: 'POST',
  });

export const createDatabaseBackup = () =>
  apiRequest('/api/system/backup', { method: 'POST' });

export const fetchWorkerHealth = () => apiRequest('/api/worker/health');

export const fetchWorkspaceDevices = () => apiRequest('/api/devices');

export const createWorkspaceDevicePairing = (deviceLabel = 'Web Companion Link') =>
  apiRequest('/api/devices/pair', { method: 'POST', body: { deviceLabel } });

export const fetchWorkspaceDeviceScans = (deviceId) =>
  apiRequest(`/api/devices/${encodeURIComponent(deviceId)}/scans`);

export const disconnectWorkspaceDevice = (deviceId) =>
  apiRequest(`/api/devices/${encodeURIComponent(deviceId)}/disconnect`, { method: 'POST' });

export function streamAutomationEvents(token, onEvent, onError) {
  if (!token) return () => {};
  const controller = new AbortController();

  (async () => {
    try {
      const res = await fetch(`${API_BASE}/api/automation/stream`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`Automation stream failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split(/\r?\n\r?\n/);
        buffer = chunks.pop() || '';
        for (const chunk of chunks) {
          const lines = chunk
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim());
          if (!lines.length) continue;
          const evt = JSON.parse(lines.join('\n'));
          onEvent?.(evt);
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
