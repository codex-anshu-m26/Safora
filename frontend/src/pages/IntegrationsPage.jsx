import { useCallback, useEffect, useState } from 'react';
import { Link2, Pause, Play, Plus, Smartphone, Trash2 } from 'lucide-react';
import {
  connectIntegration,
  createWorkspaceDevicePairing,
  disconnectWorkspaceDevice,
  fetchWorkspaceDevices,
  fetchWorkspaceDeviceScans,
  getStoredWorkspaceToken,
  updateIntegrationStatus,
} from '../services/automationApi';

export default function IntegrationsPage({ automationState, onRefresh }) {
  const [sourceType, setSourceType] = useState('url_watcher');
  const [label, setLabel] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [newSecret, setNewSecret] = useState('');
  const [err, setErr] = useState('');

  // Persistent Device Pairing state
  const [pairing, setPairing] = useState(null);
  const [persistedDevices, setPersistedDevices] = useState([]);
  const [pairedScans, setPairedScans] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(null);

  const catalog = automationState?.catalog || [];
  const sources = automationState?.sources || [];

  const loadWorkspaceDevices = useCallback(async () => {
    if (!automationState?.workspace?.id || !getStoredWorkspaceToken()) return;
    try {
      const data = await fetchWorkspaceDevices();
      const list = data.devices || [];
      setPersistedDevices(list);
      if (list.length > 0 && !selectedDeviceId) {
        setSelectedDeviceId(list[0].deviceId);
      }
    } catch {
      // Ignore transient load error if workspace session is refreshing
    }
  }, [automationState?.workspace?.id, selectedDeviceId]);

  useEffect(() => {
    loadWorkspaceDevices();
  }, [loadWorkspaceDevices]);

  async function handleConnect(e) {
    e.preventDefault();
    setErr('');
    setNewSecret('');
    try {
      const res = await connectIntegration({
        sourceType,
        label: label.trim() || undefined,
        config: targetUrl.trim() ? { targetUrl: targetUrl.trim() } : {},
      });
      if (res.webhookSecret) setNewSecret(res.webhookSecret);
      setLabel('');
      setTargetUrl('');
      await onRefresh?.();
    } catch (e2) {
      setErr(e2.message);
    }
  }

  async function handleStatus(id, status) {
    await updateIntegrationStatus(id, status);
    await onRefresh?.();
  }

  async function handleCreateDevicePairing() {
    setErr('');
    try {
      const data = await createWorkspaceDevicePairing('Web Companion Link');
      setPairing(data);
      setSelectedDeviceId(data.deviceId);
      await loadWorkspaceDevices();
    } catch (e2) {
      setErr(e2.message || 'Failed to create device pairing.');
    }
  }

  async function handleRefreshDeviceScans(targetDeviceId = selectedDeviceId || pairing?.deviceId) {
    if (!targetDeviceId) return;
    try {
      const data = await fetchWorkspaceDeviceScans(targetDeviceId);
      setSelectedDeviceId(targetDeviceId);
      setPairedScans(data.scans || []);
    } catch (e2) {
      setErr(e2.message || 'Failed to refresh synced scans.');
    }
  }

  async function handleDisconnectDevice(targetDeviceId = selectedDeviceId || pairing?.deviceId) {
    if (!targetDeviceId) return;
    try {
      await disconnectWorkspaceDevice(targetDeviceId);
      if (pairing?.deviceId === targetDeviceId) {
        setPairing(null);
      }
      if (selectedDeviceId === targetDeviceId) {
        setSelectedDeviceId(null);
        setPairedScans([]);
      }
      await loadWorkspaceDevices();
    } catch (e2) {
      setErr(e2.message || 'Failed to disconnect pairing.');
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
          <Link2 className="h-6 w-6 text-cyan-300" />
          <span>Connected Integrations</span>
        </h1>
        <p className="text-xs text-slate-400 mt-1">
          Explicitly connect, pause, or disconnect authorized monitoring sources. SAFORA only inspects
          sources you authorize and shows exact permissions for each.
        </p>
      </div>

      {/* Connect New Source */}
      <form
        onSubmit={handleConnect}
        className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4"
      >
        <h2 className="text-sm font-semibold text-white">Connect Supported Source</h2>
        <div className="grid gap-3 md:grid-cols-3">
          <select
            value={sourceType}
            onChange={(e) => setSourceType(e.target.value)}
            className="rounded-lg border border-slate-700 bg-[#060d1f] px-3 py-2 text-xs text-white"
          >
            {catalog.map((c) => (
              <option key={c.sourceType} value={c.sourceType}>
                {c.defaultLabel}
              </option>
            ))}
          </select>

          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Custom label (optional)"
            className="rounded-lg border border-slate-700 bg-[#060d1f] px-3 py-2 text-xs text-white placeholder-slate-500"
          />

          {(sourceType === 'url_watcher' ||
            sourceType === 'scheduled_url_check' ||
            sourceType === 'api_integration') && (
            <input
              type="url"
              required
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://public-url-to-watch.example"
              className="rounded-lg border border-slate-700 bg-[#060d1f] px-3 py-2 text-xs text-white placeholder-slate-500"
            />
          )}
        </div>

        {err && <div className="text-xs text-rose-300">{err}</div>}
        {newSecret && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
            <strong>Webhook Secret (shown once):</strong>{' '}
            <code className="break-all text-amber-200">{newSecret}</code>
          </div>
        )}

        <button
          type="submit"
          className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Connect Source</span>
        </button>
      </form>

      {/* Active & Paused Sources */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-white">Configured Sources ({sources.length})</h2>
        {sources.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-[#091227] p-6 text-center text-xs text-slate-400">
            No integrations connected yet. Connect a URL watcher or webhook feed above.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {sources.map((src) => (
              <div
                key={src.id}
                className="rounded-xl border border-slate-800 bg-[#091227] p-4 space-y-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-white">{src.label}</div>
                    <div className="text-[11px] text-cyan-300/80">{src.sourceType}</div>
                  </div>
                  <span
                    className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      src.status === 'connected'
                        ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                        : src.status === 'paused'
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                        : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                    }`}
                  >
                    {src.status}
                  </span>
                </div>

                {src.requiresExternalCredentials && (
                  <p className="text-[11px] text-amber-300/90">
                    Requires external provider credentials / OAuth consent for automated inbox sync.
                  </p>
                )}

                <ul className="list-disc pl-4 text-[11px] text-slate-400 space-y-0.5">
                  {src.permissions.map((p, idx) => (
                    <li key={idx}>{p}</li>
                  ))}
                </ul>

                <div className="text-[11px] text-slate-400 space-y-0.5">
                  <div>
                    Last sync:{' '}
                    {src.lastSuccessAt ? new Date(src.lastSuccessAt).toLocaleString() : 'Never'}
                    {src.nextScheduledAt &&
                      ` · Next check: ${new Date(src.nextScheduledAt).toLocaleTimeString()}`}
                  </div>
                  {src.lastError && (
                    <div className="text-rose-300">
                      Error ({src.consecutiveFailures}x): {src.lastError}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  {src.status !== 'connected' && (
                    <button
                      type="button"
                      onClick={() => handleStatus(src.id, 'connected')}
                      className="inline-flex items-center gap-1 rounded border border-teal-500/40 px-2.5 py-1 text-[11px] text-teal-200 hover:bg-teal-500/10"
                    >
                      <Play className="h-3 w-3" /> Enable
                    </button>
                  )}
                  {src.status === 'connected' && (
                    <button
                      type="button"
                      onClick={() => handleStatus(src.id, 'paused')}
                      className="inline-flex items-center gap-1 rounded border border-amber-500/40 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/10"
                    >
                      <Pause className="h-3 w-3" /> Pause
                    </button>
                  )}
                  {src.status !== 'disconnected' && (
                    <button
                      type="button"
                      onClick={() => handleStatus(src.id, 'disconnected')}
                      className="inline-flex items-center gap-1 rounded border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/10"
                    >
                      <Trash2 className="h-3 w-3" /> Disconnect
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Persistent Paired Device Sync Section */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-cyan-300" />
            <h2 className="text-sm font-semibold text-white">
              Paired Device Synchronization ({persistedDevices.length} persistent)
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCreateDevicePairing}
              className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20"
            >
              Generate Pairing Code
            </button>
            {(pairing || persistedDevices.length > 0) && (
              <>
                <button
                  type="button"
                  onClick={() => handleRefreshDeviceScans()}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:border-cyan-500/40"
                >
                  Refresh Synced Scans ({pairedScans.length})
                </button>
                <button
                  type="button"
                  onClick={() => handleDisconnectDevice()}
                  className="rounded-lg border border-rose-500/40 px-3 py-1.5 text-xs text-rose-200 hover:bg-rose-500/10"
                >
                  Disconnect Pairing
                </button>
              </>
            )}
          </div>
        </div>

        {pairing && (
          <div className="rounded-lg border border-slate-800 bg-[#060d1f] p-3.5 text-xs space-y-1.5">
            <div>
              Device ID: <code className="text-cyan-300">{pairing.deviceId}</code>
            </div>
            <div>
              One-Time Claim Code:{' '}
              <code className="font-bold text-amber-300">{pairing.claimCode}</code> (expires{' '}
              {new Date(pairing.claimExpiresAt).toLocaleTimeString()})
            </div>
          </div>
        )}

        {persistedDevices.length > 0 && (
          <div className="grid gap-2 sm:grid-cols-2">
            {persistedDevices.map((dev) => (
              <div
                key={dev.deviceId}
                className={`rounded-lg border p-3 text-xs space-y-1 ${
                  selectedDeviceId === dev.deviceId
                    ? 'border-cyan-500/50 bg-cyan-500/5'
                    : 'border-slate-800 bg-[#060d1f]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white">{dev.deviceLabel}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                      dev.companionConnected
                        ? 'bg-teal-500/15 text-teal-200'
                        : 'bg-amber-500/15 text-amber-200'
                    }`}
                  >
                    {dev.companionConnected ? 'Claimed' : 'Pending'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">
                  ID: <code>{dev.deviceId.slice(0, 12)}...</code> · Synced scans: {dev.scanCount}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
