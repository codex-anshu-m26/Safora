import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import {
  Activity,
  BarChart3,
  Bell,
  Bot,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  History,
  Info,
  LayoutDashboard,
  Link2,
  Menu,
  Radio,
  ScanSearch,
  Settings,
  ShieldAlert,
  Sliders,
  X,
  Zap,
} from 'lucide-react';
import SaforaLogo from './SaforaLogo';

const NAV_GROUPS = [
  {
    title: 'Core',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard },
      { to: '/scanner', label: 'Message Scanner', icon: ScanSearch },
      { to: '/monitoring', label: 'Live Monitoring', icon: Radio },
      { to: '/threats', label: 'Threat Intelligence', icon: ShieldAlert },
      { to: '/investigations', label: 'AI Investigations', icon: Bot },
      { to: '/actions', label: 'Automated Actions', icon: Zap },
    ],
  },
  {
    title: 'Insights & Control',
    items: [
      { to: '/reports', label: 'Reports', icon: FileText },
      { to: '/analytics', label: 'Analytics', icon: BarChart3 },
      { to: '/integrations', label: 'Integrations', icon: Link2 },
      { to: '/automation', label: 'Control Center', icon: Sliders },
      { to: '/history', label: 'Activity History', icon: History },
      { to: '/activity', label: 'Agent Activity', icon: Activity },
      { to: '/settings', label: 'Settings', icon: Settings },
      { to: '/about', label: 'About', icon: Info },
    ],
  },
];

export default function Layout({
  children,
  health,
  automationState,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);

  const geminiOk = Boolean(health?.geminiConfigured);
  const monitoringOn = Boolean(automationState?.settings?.monitoringEnabled);
  const unreadCount = automationState?.unreadNotifications || 0;
  const notifications = automationState?.notifications || [];

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-[#060d1f] text-slate-100">
      {/* Mobile Header */}
      <header className="lg:hidden sticky top-0 z-30 flex items-center justify-between border-b border-slate-800/80 bg-[#081229]/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <SaforaLogo className="h-8 w-8" />
          <div>
            <div className="text-sm font-semibold tracking-wide text-white">SAFORA</div>
            <div className="text-[11px] text-cyan-300/80">Stay aware. Stay safe.</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setNotifOpen((o) => !o)}
            className="relative rounded-lg border border-slate-700/80 bg-slate-900/80 p-2 text-slate-200"
            aria-label="Notifications"
          >
            <Bell className="h-4 w-4" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-bold text-white">
                {unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            className="rounded-lg border border-slate-700/80 bg-slate-900/80 p-2 text-slate-200 hover:border-cyan-500/40"
            aria-label="Toggle navigation menu"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </header>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="lg:hidden border-b border-slate-800 bg-[#081229] px-4 py-3 space-y-3 max-h-[75vh] overflow-y-auto">
          {NAV_GROUPS.map((group) => (
            <div key={group.title} className="space-y-1">
              <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {group.title}
              </div>
              {group.items.map(({ to, label, icon: Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={to === '/'}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-3 rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                      isActive
                        ? 'bg-cyan-500/15 text-cyan-200 border border-cyan-500/30'
                        : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
                    }`
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col border-r border-slate-800/80 bg-[#081126]/95 transition-all duration-200 ${
          collapsed ? 'w-20' : 'w-64'
        } shrink-0`}
      >
        <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-4">
          <div className="flex items-center gap-3 overflow-hidden">
            <SaforaLogo className="h-9 w-9 shrink-0" />
            {!collapsed && (
              <div className="min-w-0">
                <div className="text-base font-bold tracking-wider text-white">SAFORA</div>
                <div className="text-xs text-cyan-300/80 truncate">Stay aware. Stay safe.</div>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="rounded-md border border-slate-800 p-1 text-slate-400 hover:border-slate-700 hover:text-slate-200"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
          {NAV_GROUPS.map((group) => (
            <div key={group.title} className="space-y-1">
              {!collapsed && (
                <div className="px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {group.title}
                </div>
              )}
              {group.items.map(({ to, label, icon: Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={to === '/'}
                  className={({ isActive }) =>
                    `flex items-center gap-3 rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                      isActive
                        ? 'bg-gradient-to-r from-cyan-500/18 to-teal-500/10 text-cyan-200 border border-cyan-500/30'
                        : 'text-slate-300 hover:bg-slate-800/50 hover:text-white border border-transparent'
                    }`
                  }
                  title={collapsed ? label : undefined}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {!collapsed && <span>{label}</span>}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="border-t border-slate-800/80 p-3">
          {!collapsed ? (
            <div className="rounded-lg border border-slate-800 bg-[#0b1630] p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between text-slate-400">
                <span>Backend Engine</span>
                <span className={health ? 'text-teal-300 font-medium' : 'text-rose-300 font-medium'}>
                  {health ? 'Connected' : 'Offline'}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>Gemini Live AI</span>
                <span className={geminiOk ? 'text-cyan-300 font-medium' : 'text-amber-300 font-medium'}>
                  {geminiOk ? 'Configured' : 'Key Missing'}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>Auto-Monitor</span>
                <span className={monitoringOn ? 'text-teal-300 font-medium' : 'text-slate-400'}>
                  {monitoringOn ? 'Active' : 'Paused'}
                </span>
              </div>
            </div>
          ) : (
            <div
              className={`mx-auto h-3 w-3 rounded-full ${
                health ? (geminiOk ? 'bg-cyan-400' : 'bg-amber-400') : 'bg-rose-500'
              }`}
              title={health ? (geminiOk ? 'Backend & Gemini Ready' : 'Backend Ready (Demo Mode Only)') : 'Backend Offline'}
            />
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 relative">
        <div className="hidden lg:flex items-center justify-between border-b border-slate-800/70 bg-[#071024]/70 px-8 py-3 backdrop-blur">
          <div className="flex items-center gap-3">
            <span className="text-xs font-medium uppercase tracking-widest text-cyan-400/90">
              Automated Digital Trust &amp; Safety Platform
            </span>
            <span
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                monitoringOn
                  ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
            >
              {monitoringOn ? 'Monitoring Active' : 'Monitoring Paused'}
            </span>
          </div>

          <div className="flex items-center gap-3 text-xs">
            <span className="rounded-full border border-slate-700/80 bg-[#0b1630] px-3 py-1 text-slate-300">
              {health
                ? geminiOk
                  ? `Live Gemini (${health.geminiModel})`
                  : 'Gemini Unavailable · Demo Mode Available'
                : 'Connecting to backend...'}
            </span>

            {/* Notification Center Button */}
            <button
              type="button"
              onClick={() => setNotifOpen((o) => !o)}
              className="relative rounded-lg border border-slate-700/80 bg-[#0b1630] p-2 text-slate-200 hover:border-cyan-500/40"
              aria-label="Toggle notification center"
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-bold text-white">
                  {unreadCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Notification Drawer */}
        {notifOpen && (
          <div className="absolute right-4 top-14 z-40 w-80 sm:w-96 rounded-xl border border-slate-700 bg-[#09142b] shadow-2xl shadow-black/50 p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <div className="text-xs font-semibold uppercase tracking-wider text-white">
                Notifications ({unreadCount} unread)
              </div>
              <div className="flex items-center gap-2">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => onMarkAllNotificationsRead?.()}
                    className="inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-cyan-200"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    <span>Mark all read</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setNotifOpen(false)}
                  className="text-slate-400 hover:text-white"
                  aria-label="Close notifications"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {notifications.length === 0 ? (
              <p className="py-4 text-center text-xs text-slate-400">
                No notifications yet. High-priority threats, approvals, and job alerts appear here.
              </p>
            ) : (
              <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className={`rounded-lg border p-3 text-xs space-y-1 ${
                      n.read
                        ? 'border-slate-800 bg-[#060d1f] text-slate-400'
                        : 'border-cyan-500/35 bg-cyan-500/10 text-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{n.title}</span>
                      {!n.read && (
                        <button
                          type="button"
                          onClick={() => onMarkNotificationRead?.(n.id)}
                          className="text-[10px] text-cyan-300 hover:underline"
                        >
                          Mark read
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] leading-relaxed opacity-90">{n.message}</p>
                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <span>{new Date(n.createdAt).toLocaleTimeString()}</span>
                      <span>Email: {n.emailStatus}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 max-w-7xl w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
