/**
 * DevBrain Web / PWA 应用根组件。
 * 协调四个主工作区标签切换、全局鉴权门禁（401 自动切回 AuthGate）、采集器状态同步以及 Toast 提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_KNOWLEDGE_CATEGORIES,
  type AppSettings,
  type CollectorStatus,
  type KnowledgeCategoryConfig,
} from '@devbrain/shared';
import {
  AppShell,
  type AppTab,
  type ToastNotice,
} from './components/AppShell.js';
import { AuthGate } from './components/AuthGate.js';
import { DevBrainApiClient } from './lib/api-client.js';
import {
  loadConnectionConfig,
  type ConnectionConfig,
} from './lib/connection.js';
import { BriefingPage } from './pages/BriefingPage.js';
import { CapturePage } from './pages/CapturePage.js';
import { RunsPage } from './pages/RunsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { WikiPage } from './pages/WikiPage.js';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('briefing');
  const [connection, setConnection] = useState<ConnectionConfig>(() =>
    loadConnectionConfig(),
  );
  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  const [authRequired, setAuthRequired] = useState(false);
  const [collectorStatus, setCollectorStatus] =
    useState<CollectorStatus | null>(null);
  const [categories, setCategories] = useState<KnowledgeCategoryConfig[]>(() =>
    DEFAULT_KNOWLEDGE_CATEGORIES.map((c) => ({ ...c })),
  );
  const [toast, setToast] = useState<ToastNotice | null>(null);

  const client = useMemo(
    () =>
      new DevBrainApiClient(() => connectionRef.current, {
        onUnauthorized: () => setAuthRequired(true),
      }),
    [],
  );

  const notify = useCallback((notice: ToastNotice) => {
    setToast(notice);
  }, []);

  // 自动在 4.5 秒后收起成功提示（错误提示保留给用户手动关闭）
  useEffect(() => {
    if (!toast || toast.type === 'error') return;
    const timer = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  const refreshAppSettings = useCallback(async () => {
    if (authRequired) return;
    try {
      const settings = await client.getSettings();
      setCollectorStatus(settings.collectorStatus ?? null);
      if (settings.categories && settings.categories.length > 0) {
        setCategories(settings.categories);
      }
    } catch {
      // 401 已由 onUnauthorized 处理，其余网络错误留给当前页面感知
    }
  }, [authRequired, client]);

  useEffect(() => {
    void refreshAppSettings();
  }, [refreshAppSettings, connection]);

  const handleSettingsUpdated = useCallback((updated: AppSettings) => {
    setCategories(updated.categories);
    if (updated.collectorStatus !== undefined) {
      setCollectorStatus(updated.collectorStatus);
    }
  }, []);

  if (authRequired) {
    return (
      <AuthGate
        initialConnection={connection}
        onUnlocked={(next) => {
          setConnection(next);
          connectionRef.current = next;
          setAuthRequired(false);
        }}
      />
    );
  }

  return (
    <AppShell
      activeTab={activeTab}
      onTabChange={setActiveTab}
      collectorStatus={collectorStatus}
      hasCustomServer={Boolean(connection.serverUrl)}
      onOpenAuth={() => setAuthRequired(true)}
      toast={toast}
      onDismissToast={() => setToast(null)}
    >
      {activeTab === 'briefing' && (
        <BriefingPage
          client={client}
          categories={categories}
          onSettingsUpdated={handleSettingsUpdated}
          onNotify={notify}
          onNavigateWiki={() => setActiveTab('wiki')}
          onNavigateCapture={() => setActiveTab('capture')}
          onNavigateSettings={() => setActiveTab('settings')}
        />
      )}
      {activeTab === 'capture' && (
        <CapturePage
          client={client}
          onNotify={notify}
          onNavigateBriefing={() => setActiveTab('briefing')}
        />
      )}
      {activeTab === 'wiki' && (
        <WikiPage client={client} categories={categories} onNotify={notify} />
      )}
      {activeTab === 'runs' && <RunsPage client={client} onNotify={notify} />}
      {activeTab === 'settings' && (
        <SettingsPage
          client={client}
          connection={connection}
          onUpdateConnection={(next) => {
            setConnection(next);
            connectionRef.current = next;
          }}
          onSettingsUpdated={handleSettingsUpdated}
          onCollectorUpdated={setCollectorStatus}
          onNotify={notify}
        />
      )}
    </AppShell>
  );
}
