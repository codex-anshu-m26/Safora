import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import Layout from './components/Layout';
import OverviewPage from './pages/OverviewPage';
import ScannerPage from './pages/ScannerPage';
import HistoryPage from './pages/HistoryPage';
import ActivityPage from './pages/ActivityPage';
import AboutPage from './pages/AboutPage';
import MonitoringPage from './pages/MonitoringPage';
import ThreatsInvestigationsPage from './pages/ThreatsInvestigationsPage';
import ActionsApprovalsPage from './pages/ActionsApprovalsPage';
import ReportsAnalyticsPage from './pages/ReportsAnalyticsPage';
import IntegrationsPage from './pages/IntegrationsPage';
import AutomationControlPage from './pages/AutomationControlPage';
import SettingsPage from './pages/SettingsPage';
import { fetchHealth } from './services/api';
import {
  ensureWorkspaceSession,
  fetchAutomationOverview,
  markAllNotificationsRead,
  markNotificationRead,
  streamAutomationEvents,
} from './services/automationApi';
import {
  clearScanHistory,
  deleteScanFromHistory,
  loadScanHistory,
  saveScanToHistory,
} from './utils/historyStorage';

function SaforaAppShell() {
  const navigate = useNavigate();
  const [health, setHealth] = useState(null);
  const [history, setHistory] = useState(() => loadScanHistory());
  const [activeJob, setActiveJob] = useState(null);
  const [prefillMessage, setPrefillMessage] = useState('');
  const [workspaceToken, setWorkspaceToken] = useState('');
  const [automationState, setAutomationState] = useState(null);

  const refreshAutomation = useCallback(async () => {
    try {
      const overview = await fetchAutomationOverview();
      setAutomationState(overview);
    } catch {
      // Backend might be offline temporarily
    }
  }, []);

  const initWorkspace = useCallback(async () => {
    try {
      const { token } = await ensureWorkspaceSession();
      setWorkspaceToken(token);
      const overview = await fetchAutomationOverview();
      setAutomationState(overview);
    } catch {
      // Ignore if backend is offline
    }
  }, []);

  useEffect(() => {
    fetchHealth()
      .then((data) => setHealth(data))
      .catch(() => setHealth(null));
    initWorkspace();
  }, [initWorkspace]);

  // Real-time SSE updates + polling fallback for automated background platform
  useEffect(() => {
    if (!workspaceToken) return undefined;

    const stopSse = streamAutomationEvents(
      workspaceToken,
      (evt) => {
        if (evt?.type && evt.type !== 'connected') {
          refreshAutomation();
        }
      },
      () => {
        // Fallback handled by periodic poll below
      }
    );

    const pollTimer = setInterval(() => {
      refreshAutomation();
    }, 12000);

    return () => {
      stopSse?.();
      clearInterval(pollTimer);
    };
  }, [workspaceToken, refreshAutomation]);

  const handleJobCompleted = useCallback((completedJob) => {
    const updated = saveScanToHistory(completedJob);
    setHistory(updated);
  }, []);

  const handleOpenHistoryItem = useCallback(
    (item) => {
      if (item?.job) {
        setActiveJob(item.job);
        if (item.messagePreview) {
          setPrefillMessage(item.messagePreview);
        }
        navigate('/scanner');
      }
    },
    [navigate]
  );

  const handleDeleteScan = useCallback((id) => {
    setHistory(deleteScanFromHistory(id));
  }, []);

  const handleClearHistory = useCallback(() => {
    setHistory(clearScanHistory());
  }, []);

  const handleMarkNotifRead = useCallback(
    async (id) => {
      await markNotificationRead(id);
      refreshAutomation();
    },
    [refreshAutomation]
  );

  const handleMarkAllNotifsRead = useCallback(async () => {
    await markAllNotificationsRead();
    refreshAutomation();
  }, [refreshAutomation]);

  const clearPrefill = useCallback(() => setPrefillMessage(''), []);

  return (
    <Layout
      health={health}
      automationState={automationState}
      onMarkNotificationRead={handleMarkNotifRead}
      onMarkAllNotificationsRead={handleMarkAllNotifsRead}
    >
      <Routes>
        <Route
          path="/"
          element={
            <OverviewPage
              history={history}
              activeJob={activeJob}
              health={health}
              onOpenHistoryItem={handleOpenHistoryItem}
            />
          }
        />
        <Route
          path="/scanner"
          element={
            <ScannerPage
              health={health}
              activeJob={activeJob}
              setActiveJob={setActiveJob}
              onJobCompleted={handleJobCompleted}
              prefillMessage={prefillMessage}
              clearPrefill={clearPrefill}
            />
          }
        />
        <Route
          path="/monitoring"
          element={
            <MonitoringPage
              automationState={automationState}
              onRefresh={refreshAutomation}
              health={health}
            />
          }
        />
        <Route
          path="/threats"
          element={
            <ThreatsInvestigationsPage
              mode="threats"
              automationState={automationState}
              onRefresh={refreshAutomation}
            />
          }
        />
        <Route
          path="/investigations"
          element={
            <ThreatsInvestigationsPage
              mode="investigations"
              automationState={automationState}
              onRefresh={refreshAutomation}
            />
          }
        />
        <Route
          path="/actions"
          element={
            <ActionsApprovalsPage
              automationState={automationState}
              onRefresh={refreshAutomation}
            />
          }
        />
        <Route
          path="/reports"
          element={
            <ReportsAnalyticsPage
              mode="reports"
              automationState={automationState}
              history={history}
            />
          }
        />
        <Route
          path="/analytics"
          element={
            <ReportsAnalyticsPage
              mode="analytics"
              automationState={automationState}
              history={history}
            />
          }
        />
        <Route
          path="/integrations"
          element={
            <IntegrationsPage
              automationState={automationState}
              onRefresh={refreshAutomation}
            />
          }
        />
        <Route
          path="/automation"
          element={
            <AutomationControlPage
              automationState={automationState}
              onRefresh={refreshAutomation}
            />
          }
        />
        <Route
          path="/settings"
          element={
            <SettingsPage
              automationState={automationState}
              onRefresh={refreshAutomation}
              onWorkspaceChanged={initWorkspace}
            />
          }
        />
        <Route
          path="/history"
          element={
            <HistoryPage
              history={history}
              onOpenScan={handleOpenHistoryItem}
              onDeleteScan={handleDeleteScan}
              onClearHistory={handleClearHistory}
            />
          }
        />
        <Route path="/activity" element={<ActivityPage activeJob={activeJob} />} />
        <Route path="/about" element={<AboutPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <SaforaAppShell />
    </BrowserRouter>
  );
}
