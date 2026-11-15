import { useEffect } from 'react';
import { Toasts } from '../components/Toasts.js';
import { useStore } from '../store.js';
import { ProfilesPage } from './ProfilesPage.js';
import { AccountsPage } from './AccountsPage.js';
import { ProxiesPage } from './ProxiesPage.js';
import { SettingsPage } from './SettingsPage.js';
import { RpaPage } from './RpaPage.js';
import { AuditPage } from './AuditPage.js';

export function App() {
  const { sidebar, setSidebar, setProfiles, setGroups, setProxies, setProxyHealth, setProxyRoute, toast } = useStore();

  useEffect(() => {
    void window.shadowedge.api['profile:list'](undefined).then(setProfiles);
    void window.shadowedge.api['profileGroup:list'](undefined).then(setGroups);
    void window.shadowedge.api['proxy:list'](undefined).then(setProxies);

    const unsubscribers = [
      window.shadowedge.on['profile:status']((payload) => {
        useStore.setState((state) => ({
          profiles: state.profiles.map((p) =>
            p.id === payload.profileId ? { ...p, status: payload.status } : p,
          ),
        }));
      }),
      window.shadowedge.on['proxy:health'](setProxyHealth),
      window.shadowedge.on['proxy:routeChanged'](setProxyRoute),
      window.shadowedge.on['app:toast']((payload) => toast(payload.level, payload.message)),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [setProfiles, setGroups, setProxies, setProxyHealth, setProxyRoute, toast]);

  const tabs = [
    { key: 'profiles', label: '环境管理' },
    { key: 'proxies', label: '代理' },
    { key: 'accounts', label: '账号' },
    { key: 'rpa', label: '自动化' },
    { key: 'audit', label: '操作日志' },
    { key: 'settings', label: '设置' },
  ] as const;

  return (
    <div style={{ display: 'flex', height: '100vh', fontFamily: 'system-ui, sans-serif' }}>
      <nav
        style={{ width: 200, padding: 16, borderRight: '1px solid #e5e7eb', background: '#fafafa' }}
      >
        <h1 style={{ fontSize: 18, fontWeight: 700, marginBottom: 20 }}>ShadowEdge</h1>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setSidebar(tab.key)}
            style={{
              display: 'block',
              width: '100%',
              padding: '8px 12px',
              marginBottom: 4,
              borderRadius: 6,
              border: 'none',
              cursor: 'pointer',
              background: sidebar === tab.key ? '#1976d2' : 'transparent',
              color: sidebar === tab.key ? '#fff' : '#333',
              fontSize: 14,
              textAlign: 'left',
            }}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main style={{ flex: 1, padding: 24, overflow: 'auto' }}>
        {sidebar === 'profiles' && <ProfilesPage />}
        {sidebar === 'proxies' && <ProxiesPage />}
        {sidebar === 'accounts' && <AccountsPage />}
        {sidebar === 'rpa' && <RpaPage />}
        {sidebar === 'audit' && <AuditPage />}
        {sidebar === 'settings' && <SettingsPage />}
      </main>

      <Toasts />
    </div>
  );
}
