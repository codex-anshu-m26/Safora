import { useEffect, useState } from 'react';
import { Database, Lock, Settings, ShieldCheck, Trash2 } from 'lucide-react';
import {
  createDatabaseBackup,
  createNewWorkspace,
  pruneExpiredWorkspaceData,
  updateRetentionDays,
} from '../services/automationApi';

export default function SettingsPage({ automationState, onRefresh, onWorkspaceChanged }) {
  const workspace = automationState?.workspace;
  const auditLogs = automationState?.auditLogs || [];
  const integrity = automationState?.integrity;

  const [retention, setRetention] = useState(workspace?.retention_days || 30);
  const [newLabel, setNewLabel] = useState('');
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    if (workspace?.retention_days) {
      setRetention(workspace.retention_days);
    }
  }, [workspace?.retention_days]);

  async function handleRetentionSave(e) {
    e.preventDefault();
    try {
      await updateRetentionDays(Number(retention));
      setMsg({ type: 'info', text: `Retention updated to ${retention} days.` });
      await onRefresh?.();
    } catch (err) {
      setMsg({ type: 'error', text: err.message });
    }
  }

  async function handlePrune() {
    try {
      const res = await pruneExpiredWorkspaceData();
      setMsg({ type: 'info', text: `Pruned ${res.prunedEvents} expired event(s).` });
      await onRefresh?.();
    } catch (err) {
      setMsg({ type: 'error', text: err.message });
    }
  }

  async function handleBackup() {
    try {
      const res = await createDatabaseBackup();
      setMsg({
        type: 'info',
        text: `Created SQLite backup "${res.filename}" (${res.sizeBytes} bytes).`,
      });
      await onRefresh?.();
    } catch (err) {
      setMsg({ type: 'error', text: err.message });
    }
  }

  async function handleNewWorkspace(e) {
    e.preventDefault();
    if (!newLabel.trim()) return;
    try {
      await createNewWorkspace(newLabel.trim());
      setNewLabel('');
      setMsg({ type: 'info', text: 'Created and switched to a fresh isolated workspace.' });
      await onWorkspaceChanged?.();
    } catch (err) {
      setMsg({ type: 'error', text: err.message });
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
          <Settings className="h-6 w-6 text-cyan-300" />
          <span>Security &amp; Automation Settings</span>
        </h1>
        <p className="text-xs text-slate-400 mt-1">
          Manage workspace isolation, data retention, PII redaction guarantees, and review the
          system audit trail.
        </p>
      </div>

      {msg && (
        <div
          className={`rounded-lg border px-4 py-2 text-xs ${
            msg.type === 'error'
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200'
          }`}
        >
          {msg.text}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-4">
          <div className="flex items-center gap-2 text-white text-sm font-semibold">
            <Lock className="h-4 w-4 text-cyan-300" />
            <span>Workspace Isolation &amp; Retention</span>
          </div>
          <div className="text-xs text-slate-300 space-y-1">
            <div>
              Workspace ID: <code className="text-cyan-300">{workspace?.id || '...'}</code>
            </div>
            <div>Label: {workspace?.label}</div>
          </div>

          <form onSubmit={handleRetentionSave} className="flex flex-wrap items-center gap-2 text-xs">
            <label className="text-slate-400">Retention (days):</label>
            <input
              type="number"
              min={1}
              max={365}
              value={retention}
              onChange={(e) => setRetention(e.target.value)}
              className="w-24 rounded border border-slate-700 bg-[#060d1f] px-2.5 py-1.5 text-white"
            />
            <button
              type="submit"
              className="rounded bg-cyan-500 px-3 py-1.5 font-semibold text-slate-950"
            >
              Save
            </button>
            <button
              type="button"
              onClick={handlePrune}
              className="inline-flex items-center gap-1 rounded border border-slate-700 px-3 py-1.5 text-slate-300 hover:text-white"
            >
              <Trash2 className="h-3.5 w-3.5" /> Prune Expired Now
            </button>
            <button
              type="button"
              disabled={integrity?.driver === 'postgres'}
              onClick={handleBackup}
              title={
                integrity?.driver === 'postgres'
                  ? 'Local SQLite file backups apply only to DB_DRIVER=sqlite; use Neon/PostgreSQL snapshots for Postgres.'
                  : 'Create local SQLite VACUUM INTO snapshot'
              }
              className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Database className="h-3.5 w-3.5" />{' '}
              {integrity?.driver === 'postgres' ? 'Managed PostgreSQL' : 'Backup SQLite DB'}
            </button>
          </form>
          <div className="text-[11px] text-slate-400">
            Database Integrity ({integrity?.driver || 'sqlite'}):{' '}
            <strong className={integrity?.ok ? 'text-teal-300' : 'text-rose-300'}>
              {integrity?.result || 'pending'}
            </strong>
          </div>

          <form onSubmit={handleNewWorkspace} className="pt-3 border-t border-slate-800 flex gap-2">
            <input
              type="text"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="New isolated workspace label..."
              className="flex-1 rounded border border-slate-700 bg-[#060d1f] px-3 py-1.5 text-xs text-white"
            />
            <button
              type="submit"
              className="rounded border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-200"
            >
              New Workspace
            </button>
          </form>
        </section>

        <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
          <div className="flex items-center gap-2 text-white text-sm font-semibold">
            <ShieldCheck className="h-4 w-4 text-teal-300" />
            <span>Active Security &amp; Oversight Guarantees</span>
          </div>
          <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-300">
            <li>Policy Engine makes final action authorization decisions independently of LLMs.</li>
            <li>Sensitive/irreversible actions require explicit human approval before execution.</li>
            <li>Emails, OTP/PIN codes, and 9+ digit phone/card numbers are redacted in stored previews and synced reports.</li>
            <li>Untrusted message text cannot override prompts or trigger unallowlisted tools.</li>
            <li>SAFORA never clicks suspicious links, sends messages, or executes payments.</li>
          </ul>
        </section>
      </div>

      {/* Audit Trail */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
        <h2 className="text-sm font-semibold text-white">Security &amp; Automation Audit Trail</h2>
        {auditLogs.length === 0 ? (
          <p className="text-xs text-slate-400">No audit records yet.</p>
        ) : (
          <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1 text-xs">
            {auditLogs.map((log) => (
              <div
                key={log.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#060d1f] px-3 py-2"
              >
                <div>
                  <span className="font-mono text-cyan-300">{log.action}</span>{' '}
                  <span className="text-slate-400">
                    by {log.actor} ({log.outcome})
                  </span>
                </div>
                <span className="text-[11px] text-slate-500">
                  {new Date(log.created_at).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
