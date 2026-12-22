import { useCallback, useEffect, useState } from 'react';
import junjieMark from '../assets/junjie-mark.png';
import { Icon, type IconName } from '../components/Icon.js';
import { Toasts } from '../components/Toasts.js';
import { NotificationCenterDialog } from '../components/NotificationCenterDialog.js';
import { errorMessage, toastError, useStore, type SidebarTab } from '../store.js';
import { ProfilesPage } from './ProfilesPage.js';
import { AccountsPage } from './AccountsPage.js';
import { ProxiesPage } from './ProxiesPage.js';
import { SettingsPage } from './SettingsPage.js';
import { RpaPage } from './RpaPage.js';
import { AuditPage } from './AuditPage.js';
import { TeamPage } from './TeamPage.js';

type InitialLoad =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'error'; message: string };

const NAV_SECTIONS: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<{ key: SidebarTab; label: string; icon: IconName }>;
}> = [
  { label: '工作空间', items: [
    { key: 'profiles', label: '环境管理', icon: 'layers' },
    { key: 'proxies', label: '代理', icon: 'globe' },
    { key: 'accounts', label: '账号凭据', icon: 'key' },
  ] },
  { label: '效率工具', items: [
    { key: 'rpa', label: '自动化', icon: 'workflow' },
  ] },
  { label: '团队与安全', items: [
    { key: 'team', label: '团队与权限', icon: 'users' },
    { key: 'audit', label: '操作日志', icon: 'scroll' },
    { key: 'settings', label: '设置', icon: 'settings' },
  ] },
];

export function App() {
  const { sidebar, setSidebar, profiles, proxies, rpaRuns, setProfiles, setGroups, setProxies,
    setProxyHealth, setProxyLatency, setProxyRoute, setRpaRuns, toast } = useStore();
  const [initialLoad, setInitialLoad] = useState<InitialLoad>({ status: 'loading' });
  const [notificationCenterOpen, setNotificationCenterOpen] = useState(false);
  const unreadNotificationCount = useStore((state) => state.notifications.filter((item) => !item.read).length);

  const loadInitialData = useCallback(async (background = false) => {
    // 后台同步只更新数据，不能卸载当前页面，否则弹窗、输入内容和滚动位置都会丢失。
    if (!background) setInitialLoad({ status: 'loading' });
    try {
      // 全部成功后才进入列表，避免 IPC 故障被各页面的空数组初始值伪装成“没有数据”。
      const [profileList, groupList, proxyList] = await Promise.all([
        window.shadowedge.api['profile:list'](undefined),
        window.shadowedge.api['profileGroup:list'](undefined),
        window.shadowedge.api['proxy:list'](undefined),
      ]);
      setProfiles(profileList);
      setGroups(groupList);
      setProxies(proxyList);
      setInitialLoad({ status: 'ready' });
    } catch (error) {
      if (background) return;
      setInitialLoad({ status: 'error', message: errorMessage(error) });
    }
  }, [setGroups, setProfiles, setProxies]);

  useEffect(() => {
    void loadInitialData();
    const unsubscribers = [
      window.shadowedge.on['profile:status']((payload) => {
        useStore.setState((state) => ({
          profiles: state.profiles.map((profile) =>
            profile.id === payload.profileId ? { ...profile, status: payload.status, detail: payload.detail } : profile,
          ),
        }));
      }),
      window.shadowedge.on['proxy:health'](setProxyHealth),
      window.shadowedge.on['proxy:latency'](setProxyLatency),
      window.shadowedge.on['proxy:routeChanged'](setProxyRoute),
      window.shadowedge.on['app:toast']((payload) => toast(payload.level, payload.message, { source: 'profiles' })),
      window.shadowedge.on['configurationBinding:changed'](() => { void loadInitialData(true); }),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [loadInitialData, setProxyHealth, setProxyLatency, setProxyRoute, toast]);

  const hasActiveRpaRuns = rpaRuns.some((run) => run.status === 'queued' || run.status === 'running');
  useEffect(() => {
    if (!hasActiveRpaRuns) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reportedPollError = false;

    const poll = async () => {
      try {
        const runs = await window.shadowedge.api['rpa:listRuns']({ limit: 100 });
        if (disposed) return;
        setRpaRuns(runs);
        reportedPollError = false;
      } catch (error) {
        if (disposed) return;
        // 后台轮询失败只提醒一次；下一轮成功后再允许提示新的故障。
        if (!reportedPollError) {
          toastError(error, { source: 'rpa' });
          reportedPollError = true;
        }
      }
      if (!disposed && useStore.getState().rpaRuns.some((run) => run.status === 'queued' || run.status === 'running')) {
        timer = setTimeout(() => void poll(), 1000);
      }
    };

    timer = setTimeout(() => void poll(), 1000);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasActiveRpaRuns, setRpaRuns]);

  const currentSection = NAV_SECTIONS.find((section) => section.items.some((item) => item.key === sidebar));
  const currentTab = currentSection?.items.find((item) => item.key === sidebar);

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <div className="app-brand">
          <div className="brand-mark"><img src={junjieMark} alt="钧界 JueJie" /></div>
          <div><div className="brand-name">钧界</div><div className="brand-caption">JueJie</div></div>
        </div>
        <div className="workspace-card">
          <div className="workspace-avatar">JJ</div>
          <div><div className="workspace-name">个人工作空间</div><div className="workspace-meta"><span className="online-dot" />本地模式</div></div>
        </div>
        <nav aria-label="主导航">
          {NAV_SECTIONS.map((section) => (
            <div key={section.label}>
              <div className="nav-section">{section.label}</div>
              {section.items.map((tab) => (
                <button key={tab.key} type="button" aria-label={tab.label} aria-current={sidebar === tab.key ? 'page' : undefined}
                  className={`nav-item${sidebar === tab.key ? ' active' : ''}`} onClick={() => setSidebar(tab.key)}>
                  <Icon name={tab.icon} size={17} /><span>{tab.label}</span>
                  {tab.key === 'profiles' && <span className="nav-count">{profiles.length}</span>}
                  {tab.key === 'proxies' && <span className="nav-count">{proxies.length}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div className="security-note"><Icon name="shield" size={16} /><div>本地加密保护<small>敏感数据不会明文存储</small></div></div>
          <div className="app-version">JueJie · V0.1.0</div>
        </div>
      </aside>

      <main className="app-main">
        <header className="app-topbar">
          <div className="breadcrumb"><span>{currentSection?.label}</span><Icon name="chevron" /><strong>{currentTab?.label}</strong></div>
          <div className="topbar-actions">
            <button type="button" className="notification-bell" aria-label={`通知中心，${unreadNotificationCount} 条未读`}
              aria-haspopup="dialog" aria-expanded={notificationCenterOpen} aria-controls="notification-center" title="通知中心"
              onClick={() => setNotificationCenterOpen(true)}>
              <Icon name="bell" size={17} />
              {unreadNotificationCount > 0 && (
                <span className="notification-badge" aria-hidden="true">{unreadNotificationCount}</span>
              )}
            </button>
            <div className="local-badge"><Icon name="shield" size={13} />本地加密 · 云端同步可选</div>
          </div>
        </header>
        <div className="app-content">
          {sidebar === 'team' ? <TeamPage onOpenAccountSettings={() => setSidebar('settings')} /> : <>
          {initialLoad.status === 'loading' && (
            <section role="status" className="loading-card"><span className="loading-spinner" /><h2>正在准备工作空间</h2><p>安全读取本地环境、分组和代理配置…</p></section>
          )}
          {initialLoad.status === 'error' && (
            <section role="alert" className="error-card">
              <h2 style={{ color: '#b91c1c' }}>本地配置加载失败</h2>
              <p>这不代表配置已被删除。请重试；如果仍失败，请先保留当前数据库并排查错误。</p>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#7f1d1d' }}>{initialLoad.message}</pre>
              <button type="button" className="button primary" onClick={() => void loadInitialData()}>重新加载配置</button>
            </section>
          )}
          {initialLoad.status === 'ready' && (
            <>
              {sidebar === 'profiles' && <ProfilesPage />}
              {sidebar === 'proxies' && <ProxiesPage />}
              {sidebar === 'accounts' && <AccountsPage />}
              {sidebar === 'rpa' && <RpaPage />}
              {sidebar === 'audit' && <AuditPage />}
              {sidebar === 'settings' && <SettingsPage />}
            </>
          )}
          </>}
        </div>
      </main>
      {notificationCenterOpen && (
        <NotificationCenterDialog
          currentSidebar={sidebar}
          onClose={() => setNotificationCenterOpen(false)}
          onOpenPage={(tab, resource) => {
            setNotificationCenterOpen(false);
            setSidebar(tab);
            if (tab === 'proxies' && resource?.type === 'proxy') {
              useStore.getState().requestProxyFocus(resource.id);
            }
          }}
        />
      )}
      {!notificationCenterOpen && <Toasts />}
    </div>
  );
}
