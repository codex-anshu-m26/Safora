import { useState } from 'react';
import { CheckCircle2, RotateCcw, ShieldCheck, XCircle, Zap } from 'lucide-react';
import { decideApproval, retryFailedAction } from '../services/automationApi';

export default function ActionsApprovalsPage({ automationState, onRefresh }) {
  const [notes, setNotes] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [msg, setMsg] = useState('');

  const approvals = automationState?.approvals || [];
  const actions = automationState?.actions || [];
  const pending = approvals.filter((a) => a.status === 'pending');

  async function handleDecision(approvalId, decision) {
    setBusyId(approvalId);
    setMsg('');
    try {
      await decideApproval(approvalId, decision, notes[approvalId] || '');
      setMsg(`Approval ${decision === 'approve' ? 'approved and executed' : 'rejected'}.`);
      await onRefresh?.();
    } catch (err) {
      setMsg(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
          <Zap className="h-6 w-6 text-cyan-300" />
          <span>Automated Actions &amp; Human Approvals</span>
        </h1>
        <p className="text-xs text-slate-400 mt-1">
          Every action is authorized by the deterministic Policy Engine. Sensitive or irreversible
          actions wait here for explicit human approval.
        </p>
      </div>

      {msg && (
        <div className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-4 py-2.5 text-xs text-cyan-200">
          {msg}
        </div>
      )}

      {/* Pending Approvals */}
      <section className="rounded-xl border border-amber-500/30 bg-[#091227] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">
            Pending User Approvals ({pending.length})
          </h2>
        </div>

        {pending.length === 0 ? (
          <p className="text-xs text-slate-400">No actions awaiting approval right now.</p>
        ) : (
          <div className="space-y-3">
            {pending.map((app) => (
              <div
                key={app.id}
                className="rounded-lg border border-slate-800 bg-[#060d1f] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-cyan-300">
                      {app.actionType}
                    </span>
                    <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] uppercase text-amber-200">
                      Risk: {app.riskClassification}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    {new Date(app.createdAt).toLocaleString()}
                  </span>
                </div>
                <p className="text-xs text-slate-300">{app.reason}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    placeholder="Optional decision note..."
                    value={notes[app.id] || ''}
                    onChange={(e) => setNotes((n) => ({ ...n, [app.id]: e.target.value }))}
                    className="flex-1 min-w-48 rounded-md border border-slate-700 bg-[#091227] px-3 py-1.5 text-xs text-white"
                  />
                  <button
                    type="button"
                    disabled={busyId === app.id}
                    onClick={() => handleDecision(app.id, 'approve')}
                    className="inline-flex items-center gap-1.5 rounded-md bg-teal-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-teal-400 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Approve &amp; Execute
                  </button>
                  <button
                    type="button"
                    disabled={busyId === app.id}
                    onClick={() => handleDecision(app.id, 'reject')}
                    className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Action Execution Audit Log */}
      <section className="rounded-xl border border-slate-800 bg-[#091227] p-5 space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-cyan-300" />
          <h2 className="text-sm font-semibold text-white">
            Action Execution Records ({actions.length})
          </h2>
        </div>

        {actions.length === 0 ? (
          <p className="text-xs text-slate-400">No actions recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Action</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Authorization</th>
                  <th className="py-2 pr-4">Reversibility</th>
                  <th className="py-2 pr-4">Time</th>
                  <th className="py-2">Control</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {actions.map((act) => (
                  <tr key={act.id} className="text-slate-300">
                    <td className="py-2.5 pr-4 font-mono text-cyan-200">{act.actionType}</td>
                    <td className="py-2.5 pr-4 capitalize">{act.status}</td>
                    <td className="py-2.5 pr-4 text-slate-400">{act.authorizationStatus}</td>
                    <td className="py-2.5 pr-4 capitalize text-slate-400">{act.reversibility}</td>
                    <td className="py-2.5 pr-4 text-slate-500">
                      {new Date(act.createdAt).toLocaleTimeString()}
                    </td>
                    <td className="py-2.5">
                      {act.status === 'failed' && (
                        <button
                          type="button"
                          onClick={async () => {
                            await retryFailedAction(act.id);
                            await onRefresh?.();
                          }}
                          className="inline-flex items-center gap-1 rounded border border-cyan-500/40 px-2 py-0.5 text-[11px] text-cyan-200"
                        >
                          <RotateCcw className="h-3 w-3" /> Retry
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
