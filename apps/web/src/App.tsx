import { useCallback, useEffect, useState } from 'react';
import type { CloudProfile, CloudProxy, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from './store.js';
import { getLocalBridge } from './lib/bridge.js';
import { BRAND, brandKernelLabel, brandShellLabel } from './lib/brand.js';
import { AuthAirlock } from './components/AuthAirlock.js';
import { BrandLogo } from './components/BrandMark.js';
import { BrandTip } from './components/BrandTip.js';
import { CommandPalette } from './components/CommandPalette.js';
import { LiveOpsDock } from './components/LiveOpsDock.js';
import { InspectorDrawer } from './components/InspectorDrawer.js';
import {
  CreateAccountModal,
  CreateProfileModal,
  CreateProxyModal,
} from './components/CreateModals.js';
import {
  PurchaseDeviceModal,
  type CustomDeviceDraftPreset,
} from './components/PurchaseDeviceModal.js';
import {
  EditProxyModal,
  GroupManagerModal,
  KernelSettingsModal,
} from './components/GroupAndProxyModals.js';
import { ProfilesView } from './pages/ProfilesView.js';
import {
  AgentRpaView,
  AuditView,
  BillingReservedView,
  PluginsView,
  ProxiesView,
  TeamAndLeasesView,
} from './pages/SecondaryViews.js';

export function App() {
  const {
    tokens,
    scope,
    organization,
    theme,
    toggleTheme,
    pillar,
    setPillar,
    managePage,
    setManagePage,
    capabilities,
    setCapabilities,
    setMigrationSummary,
    setScope,
    clearAuth,
    setCommandPaletteOpen,
    patchRuntime,
    refreshCloudData,
    pushToast,
    toasts,
    runtimeByProfile,
    profiles,
    proxies,
    leases,
    apiBaseUrl,
  } = useConsoleStore();

  useEffect(() => {
    document.title = `${BRAND.displayName} · ${BRAND.consoleSubtitle}`;
    const sp = new URLSearchParams(window.location.search);
    const reqTab = sp.get('tab');
    const reqPillar = sp.get('pillar');
    if (reqPillar === 'manage' || reqPillar === 'plugins' || reqPillar === 'agent') {
      setPillar(reqPillar);
    }
    if (reqTab === 'profiles' || reqTab === 'proxies' || reqTab === 'team' || reqTab === 'audit' || reqTab === 'billing') {
      setPillar('manage');
      setManagePage(reqTab);
    }

    const isAllowedHostOrigin = (origin: string): boolean => {
      if (origin === window.location.origin) return true;
      if (!import.meta.env.DEV) return false;
      try {
        const u = new URL(origin);
        return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      } catch {
        return false;
      }
    };

    const onHostMessage = (event: MessageEvent) => {
      if (!isAllowedHostOrigin(event.origin)) return;
      const data = event.data as { type?: string; pillar?: string; tab?: string } | null;
      if (!data || data.type !== 'SHADOWEDGE_NAVIGATE') return;
      if (data.pillar === 'manage' || data.pillar === 'plugins' || data.pillar === 'agent') {
        setPillar(data.pillar);
      }
      if (
        data.tab === 'profiles' ||
        data.tab === 'proxies' ||
        data.tab === 'team' ||
        data.tab === 'audit' ||
        data.tab === 'billing'
      ) {
        setPillar('manage');
        setManagePage(data.tab);
      }
    };
    window.addEventListener('message', onHostMessage);
    return () => window.removeEventListener('message', onHostMessage);
  }, [setPillar, setManagePage]);

  const [createProfileOpen, setCreateProfileOpen] = useState(false);
  const [customDevicePreset, setCustomDevicePreset] = useState<CustomDeviceDraftPreset>();
  const [purchaseDeviceOpen, setPurchaseDeviceOpen] = useState(false);
  const [groupsModalOpen, setGroupsModalOpen] = useState(false);
  const [createProxyOpen, setCreateProxyOpen] = useState(false);
  const [editingProxy, setEditingProxy] = useState<CloudProxy>();
  const [kernelModalOpen, setKernelModalOpen] = useState(false);
  const [addAccountProfileId, setAddAccountProfileId] = useState<Uuid>();

  // 1. 初始化 Local Bridge 能力探测 + 事件订阅
  useEffect(() => {
    const bridge = getLocalBridge();
    if (!bridge) return;
    void bridge
      .invoke('runtime:getCapabilities')
      .then((cap) => {
        setCapabilities(cap);
        if (cap.shellKind === 'electron-thin' && cap.platform === 'macos') {
          document.documentElement.dataset.shell = 'electron-macos';
        }
      })
      .catch(() => undefined);

    const unsubs = [
      bridge.subscribe('runtime:profileStatus', (ev) => {
        patchRuntime(ev.profileId, {
          status: ev.status,
          stage: ev.stage,
          stageStatus: ev.stageStatus,
          detail: ev.detail,
          exitIp: ev.exitIp,
          leaseExpiresAt: ev.leaseExpiresAt,
          configOutdated: ev.configOutdated,
        });
        if (ev.status === 'running' || ev.status === 'idle') {
          void refreshCloudData();
        }
      }),
      bridge.subscribe('runtime:proxyRouteChanged', (proxyStatus) => {
        patchRuntime(proxyStatus.profileId, { proxyStatus });
      }),
      bridge.subscribe('runtime:stateSyncChanged', (ev) => {
        patchRuntime(ev.profileId, { stateSyncStatus: ev.status });
        if (ev.status === 'queued_offline') {
          pushToast('warn', '网络波动：关闭快照已加密暂存本机，联网后将自动续传云端');
        }
      }),
      bridge.subscribe('runtime:sessionRevoked', (ev) => {
        pushToast('warn', ev.detail ?? '云端租约或登录会话已撤销');
        if (ev.reason === 'token_expired') {
          clearAuth();
        } else {
          void refreshCloudData();
        }
      }),
    ];
    return () => unsubs.forEach((fn) => fn());
  }, [clearAuth, patchRuntime, pushToast, refreshCloudData, setCapabilities]);

  // 2. 登录后同步 Session 到 Local Bridge、拉取云端主数据并检查存量老库
  useEffect(() => {
    if (!tokens || !scope) return;
    const bridge = getLocalBridge();
    if (bridge) {
      void bridge
        .invoke('runtime:syncAuthSession', {
          apiBaseUrl,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          session: tokens.session,
          ownerScope: scope,
        })
        .catch(() => undefined);
      void bridge
        .invoke('migration:inspectLocal')
        .then((summary) => setMigrationSummary(summary))
        .catch(() => undefined);
    }
    void refreshCloudData();
  }, [apiBaseUrl, refreshCloudData, scope, setMigrationSummary, tokens]);

  // 3. 全局 ⌘K / Ctrl+K 快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!useConsoleStore.getState().commandPaletteOpen);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setCommandPaletteOpen]);

  const handleLaunchProfile = useCallback(
    async (profile: CloudProfile) => {
      const bridge = getLocalBridge();
      if (!bridge) {
        pushToast('warn', `当前在普通浏览器中查看，请在${BRAND.browserNameZh}内启动本地隔离设备`);
        return;
      }
      patchRuntime(profile.id, {
        status: 'launching',
        stage: 'fingerprint-audit',
        stageStatus: 'running',
        detail: '正在向云端申请一次性启动票据并执行启动前闸门…',
      });
      try {
        const ticket = await cloudApi.issueLaunchTicket(profile.id);
        await bridge.invoke('profile:launch', {
          profileId: profile.id,
          launchTicket: ticket.launchTicket,
        });
        pushToast('ok', `已成功拉起隔离设备「${profile.name}」`);
      } catch (error) {
        const msg = formatError(error);
        patchRuntime(profile.id, { status: 'error', detail: msg });
        pushToast('error', msg);
      }
    },
    [patchRuntime, pushToast],
  );

  const handleStopProfile = useCallback(
    async (profileId: string) => {
      const bridge = getLocalBridge();
      if (!bridge) return;
      try {
        await bridge.invoke('profile:close', profileId);
        patchRuntime(profileId, { status: 'idle', detail: undefined });
        pushToast('info', '已安全保存加密快照、停止设备并释放云端租约');
        await refreshCloudData();
      } catch (error) {
        pushToast('error', formatError(error));
      }
    },
    [patchRuntime, pushToast, refreshCloudData],
  );

  const handleStopAll = useCallback(async () => {
    const bridge = getLocalBridge();
    const activeIds = Object.entries(useConsoleStore.getState().runtimeByProfile)
      .filter(([, rt]) => rt.status === 'running')
      .map(([id]) => id);
    if (!bridge || activeIds.length === 0) return;
    try {
      await bridge.invoke('profile:closeMany', activeIds);
      for (const id of activeIds) patchRuntime(id, { status: 'idle', detail: undefined });
      pushToast('info', `已安全停止 ${activeIds.length} 台运行中的隔离设备`);
      await refreshCloudData();
    } catch (error) {
      pushToast('error', formatError(error));
    }
  }, [patchRuntime, pushToast, refreshCloudData]);

  const handleFocusProfile = useCallback(
    async (profileId: string) => {
      const bridge = getLocalBridge();
      if (!bridge) return;
      try {
        await bridge.invoke('profile:focus', profileId);
      } catch (error) {
        pushToast('error', formatError(error));
      }
    },
    [pushToast],
  );

  const handleForceTakeover = useCallback(
    async (profileId: string) => {
      if (!window.confirm('确定以管理员身份强制释放该店铺的活跃租约吗？原持有端将在下次心跳时安全停止。')) {
        return;
      }
      try {
        await cloudApi.forceReleaseLease(profileId);
        pushToast('ok', '已强制释放租约，现在可在本机启动该设备');
        await refreshCloudData();
      } catch (error) {
        pushToast('error', formatError(error));
      }
    },
    [pushToast, refreshCloudData],
  );

  const handleLogout = async () => {
    const activeCount = Object.values(runtimeByProfile).filter(
      (rt) => rt.status === 'running' || rt.status === 'launching',
    ).length;
    if (activeCount > 0) {
      const confirmed = window.confirm(
        `当前本机仍有 ${activeCount} 台隔离设备运行中。退出登录将先安全保存快照并关闭全部设备，确定继续？`,
      );
      if (!confirmed) return;
    }
    const bridge = getLocalBridge();
    try {
      if (bridge) await bridge.invoke('runtime:clearAuthSession', { forceCloseActive: true });
      if (tokens?.accessToken) await cloudApi.logout().catch(() => undefined);
    } finally {
      clearAuth();
      pushToast('info', '已安全退出云端工作空间');
    }
  };

  const isEmbedMode = (() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('embed') === '1') {
        sessionStorage.setItem('shadowedge_embed_mode', '1');
        return true;
      }
      if (sp.get('embed') === '0') {
        sessionStorage.removeItem('shadowedge_embed_mode');
        return false;
      }
      return sessionStorage.getItem('shadowedge_embed_mode') === '1';
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    if (isEmbedMode) {
      document.documentElement.dataset.embed = '1';
      document.documentElement.dataset.theme = 'daylight';
    } else {
      delete document.documentElement.dataset.embed;
    }
  }, [isEmbedMode]);

  if (!tokens) {
    return (
      <>
        <AuthAirlock />
        <ToastStack toasts={toasts} />
      </>
    );
  }

  const orgContext = organization?.status === 'ready' ? organization.context : undefined;
  const userInitial = (tokens.session.user.displayName || tokens.session.user.email || BRAND.shortMark)
    .trim()
    .slice(0, 1)
    .toUpperCase();

  return (
    <div className="console-root" style={isEmbedMode ? { gridTemplateColumns: '1fr' } : undefined}>
      {/* Left 68px Tactical Pillar Rail (hidden in embed mode inside LankunShell) */}
      {!isEmbedMode && (
      <aside className="pillar-rail" aria-label="主能力支柱">
        <BrandTip
          title={BRAND.displayName}
          desc={
            capabilities
              ? `${brandShellLabel(capabilities.shellKind)} · ${brandKernelLabel(capabilities.kernelVersion)}`
              : `${BRAND.consoleSubtitle} · 纯云端访问`
          }
          tone={capabilities ? 'ok' : 'cyan'}
          placement="right"
        >
          <button
            type="button"
            className="brand-rail-btn"
            aria-label={BRAND.displayName}
            onClick={() => {
              setPillar('manage');
              setManagePage('profiles');
            }}
          >
            <BrandLogo size={32} />
          </button>
        </BrandTip>

        <nav className="pillar-nav">
          <BrandTip
            title="设备与代理管理"
            desc="隔离设备调度、双层多跳代理、团队租约与风控审计"
            placement="right"
          >
            <button
              type="button"
              className={`pillar-btn${pillar === 'manage' ? ' active' : ''}`}
              onClick={() => setPillar('manage')}
            >
              <svg width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 24 24">
                <rect x="3" y="4" width="18" height="12" rx="2" />
                <path d="M7 20h10M12 16v4" />
              </svg>
              <span>管理</span>
            </button>
          </BrandTip>

          <BrandTip
            title="扩展与插件中心"
            desc={`管理${BRAND.helperNameZh}与团队云端分发扩展`}
            placement="right"
          >
            <button
              type="button"
              className={`pillar-btn${pillar === 'plugins' ? ' active' : ''}`}
              onClick={() => setPillar('plugins')}
            >
              <svg width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 24 24">
                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
              </svg>
              <span>插件</span>
            </button>
          </BrandTip>

          <BrandTip
            title="AI Agent & RPA"
            desc="云端编排自动化任务，由本机安全内核无痕执行"
            placement="right"
          >
            <button
              type="button"
              className={`pillar-btn${pillar === 'agent' ? ' active' : ''}`}
              onClick={() => setPillar('agent')}
            >
              <svg width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 24 24">
                <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
              <span>AI Agent</span>
            </button>
          </BrandTip>
        </nav>

        <div className="rail-footer">
          <BrandTip
            title={capabilities ? `${BRAND.engineNameZh}在线` : '纯网页模式'}
            desc={
              capabilities
                ? `${brandKernelLabel(capabilities.kernelVersion)} · 点击查看引擎状态与内核更新`
                : `未检测到本地引擎，点击查看如何接入${BRAND.browserNameZh}`
            }
            tone={capabilities ? 'ok' : 'warn'}
            placement="right"
          >
            <button
              type="button"
              aria-label="本地执行引擎与内核状态"
              onClick={() => setKernelModalOpen(true)}
              style={{
                width: 38,
                height: 38,
                borderRadius: 11,
                display: 'grid',
                placeItems: 'center',
                background: capabilities ? 'var(--ok-soft)' : 'var(--warn-soft)',
                border: `1px solid ${capabilities ? 'rgba(16,185,129,0.28)' : 'rgba(245,158,11,0.3)'}`,
              }}
            >
              <span className={`led ${capabilities ? 'led-ok' : 'led-amber'}`} />
            </button>
          </BrandTip>
        </div>
      </aside>
      )}

      {/* Main Column */}
      <div className="console-main">
        {/* Top Command Bar (hidden in embed mode to blend natively with LankunShell) */}
        {!isEmbedMode && (
        <header className="topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
            <select
              aria-label="切换工作空间"
              className="btn btn-sm"
              style={{ maxWidth: 200 }}
              value={scope ? `${scope.ownerType}:${scope.ownerId}` : ''}
              onChange={(e) => {
                const [ownerType, ownerId] = e.target.value.split(':');
                if ((ownerType === 'personal' || ownerType === 'organization') && ownerId) {
                  setScope({ ownerType, ownerId });
                }
              }}
            >
              <option value={`personal:${tokens.session.workspace.id}`}>
                个人空间 · {tokens.session.user.displayName}
              </option>
              {orgContext && (
                <option value={`organization:${orgContext.organization.id}`}>
                  团队空间 · {orgContext.organization.name}
                </option>
              )}
            </select>

            <BrandTip
              title="快速指令面板"
              desc="一键搜索店铺、切换视图、拉起设备或执行全局指令"
              kbd="⌘K"
              placement="bottom"
            >
              <button
                type="button"
                className="cmd-trigger"
                onClick={() => setCommandPaletteOpen(true)}
              >
                <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <span>搜索设备、代理、时区或执行指令…</span>
                <kbd className="kbd mono">⌘K</kbd>
              </button>
            </BrandTip>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <BrandTip
              title={`${BRAND.nameZh}云端实时控制面`}
              desc={`已接入 ${apiBaseUrl} · 租约锁与加密配置实时同步`}
              tone="cyan"
              placement="bottom"
            >
              <span className="badge badge-cyan mono" style={{ cursor: 'default' }}>
                <span className="led led-cyan" />
                {BRAND.nameZh}云控在线
              </span>
            </BrandTip>

            <BrandTip
              title={tokens.session.user.displayName}
              desc={tokens.session.user.email}
              tone="ok"
              placement="bottom"
            >
              <span className="user-chip">
                <span className="user-avatar">{userInitial}</span>
                <span style={{ maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {tokens.session.user.displayName}
                </span>
              </span>
            </BrandTip>

            <BrandTip
              title="切换主题模式"
              desc="暗黑模式（黑曜石）/ 浅色模式（日光精密）"
              placement="bottom"
            >
              <button
                type="button"
                className="btn btn-sm"
                onClick={toggleTheme}
                aria-label="切换暗黑或浅色主题"
              >
                {theme === 'obsidian' ? '☾ 暗黑' : '☀ 浅色'}
              </button>
            </BrandTip>

            {!isEmbedMode && (
              <button type="button" className="btn btn-sm" onClick={() => void handleLogout()}>
                退出登录
              </button>
            )}
          </div>
        </header>
        )}

        {/* Secondary Sub-Nav under 管理 pillar (hidden in embed mode; Lankun sidebar handles navigation) */}
        {!isEmbedMode && pillar === 'manage' && (
          <nav className="subnav" aria-label="管理模块导航">
            {(
              [
                ['profiles', '店铺管理', profiles.length],
                ['proxies', '设备管理', proxies.length],
                ['team', '团队与租约', leases.length],
                ['audit', '风控审计', undefined],
                ['billing', '费用管理', undefined],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                className={`subnav-btn${managePage === key ? ' active' : ''}`}
                onClick={() => setManagePage(key)}
              >
                <span>{label}</span>
                {typeof count === 'number' && count > 0 && (
                  <span className="subnav-count mono">{count}</span>
                )}
              </button>
            ))}
          </nav>
        )}

        {/* Active Page View */}
        <main className="content-scroll">
          {pillar === 'manage' && managePage === 'profiles' && (
            <ProfilesView
              onLaunch={(p) => void handleLaunchProfile(p)}
              onStop={(id) => void handleStopProfile(id)}
              onFocus={(id) => void handleFocusProfile(id)}
              onForceTakeover={(id) => void handleForceTakeover(id)}
              onOpenCreate={() => {
                setCustomDevicePreset(undefined);
                setCreateProfileOpen(true);
              }}
              onOpenPurchase={() => setPurchaseDeviceOpen(true)}
              onOpenGroups={() => setGroupsModalOpen(true)}
            />
          )}
          {pillar === 'manage' && managePage === 'proxies' && (
            <ProxiesView
              onOpenCreate={() => setCreateProxyOpen(true)}
              onOpenEdit={(px) => setEditingProxy(px)}
              onOpenPurchase={() => setPurchaseDeviceOpen(true)}
            />
          )}
          {pillar === 'manage' && managePage === 'team' && (
            <TeamAndLeasesView onForceTakeover={(id) => void handleForceTakeover(id)} />
          )}
          {pillar === 'manage' && managePage === 'audit' && <AuditView />}
          {pillar === 'manage' && managePage === 'billing' && <BillingReservedView />}
          {pillar === 'plugins' && <PluginsView />}
          {pillar === 'agent' && <AgentRpaView />}
        </main>

        {/* Floating Live Operations Dock */}
        <LiveOpsDock
          onFocusProfile={(id) => void handleFocusProfile(id)}
          onStopProfile={(id) => void handleStopProfile(id)}
          onStopAll={() => void handleStopAll()}
        />

        {/* Centered Device Detail & Inline Editor Modal */}
        <InspectorDrawer
          onLaunch={(p) => void handleLaunchProfile(p)}
          onStop={(id) => void handleStopProfile(id)}
          onFocus={(id) => void handleFocusProfile(id)}
          onForceTakeover={(id) => void handleForceTakeover(id)}
          onOpenAddAccount={(profileId) => setAddAccountProfileId(profileId)}
        />
      </div>

      {/* Global Command Palette & Modals */}
      <CommandPalette
        onLaunchProfile={(p) => void handleLaunchProfile(p)}
        onFocusProfile={(id) => void handleFocusProfile(id)}
        onStopAll={() => void handleStopAll()}
        onOpenCreateProfile={() => {
          setCustomDevicePreset(undefined);
          setCreateProfileOpen(true);
        }}
        onOpenPurchaseDevice={() => setPurchaseDeviceOpen(true)}
      />
      {purchaseDeviceOpen && (
        <PurchaseDeviceModal
          onClose={() => setPurchaseDeviceOpen(false)}
          onSwitchToCustom={(preset) => {
            setPurchaseDeviceOpen(false);
            setCustomDevicePreset(preset);
            setCreateProfileOpen(true);
          }}
        />
      )}
      {createProfileOpen && (
        <CreateProfileModal
          initialPreset={customDevicePreset}
          onClose={() => {
            setCreateProfileOpen(false);
            setCustomDevicePreset(undefined);
          }}
        />
      )}
      {groupsModalOpen && <GroupManagerModal onClose={() => setGroupsModalOpen(false)} />}
      {createProxyOpen && <CreateProxyModal onClose={() => setCreateProxyOpen(false)} />}
      {editingProxy && (
        <EditProxyModal proxy={editingProxy} onClose={() => setEditingProxy(undefined)} />
      )}
      {kernelModalOpen && <KernelSettingsModal onClose={() => setKernelModalOpen(false)} />}
      {addAccountProfileId && (
        <CreateAccountModal
          profileId={addAccountProfileId}
          onClose={() => setAddAccountProfileId(undefined)}
        />
      )}
      <ToastStack toasts={toasts} />
    </div>
  );
}

function ToastStack({ toasts }: { toasts: ReturnType<typeof useConsoleStore.getState>['toasts'] }) {
  const dismissToast = useConsoleStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="region" aria-live="polite" aria-label="系统提示">
      {toasts.map((t) => {
        const meta =
          t.level === 'error'
            ? { color: 'var(--danger)', tag: `${BRAND.nameZh} · 操作受阻` }
            : t.level === 'ok'
              ? { color: 'var(--ok)', tag: `${BRAND.nameZh} · 执行完成` }
              : t.level === 'warn'
                ? { color: 'var(--warn)', tag: `${BRAND.nameZh} · 安全提醒` }
                : { color: 'var(--cyan)', tag: `${BRAND.nameZh} · 系统提示` };
        return (
          <div
            key={t.id}
            className="glass-panel toast-item"
            style={{ ['--toast-accent' as string]: meta.color }}
            onClick={() => dismissToast(t.id)}
          >
            <BrandLogo size={20} glow={false} />
            <div className="toast-body">
              <span className="toast-tag mono">{meta.tag}</span>
              <span className="toast-msg">{t.message}</span>
            </div>
            <span style={{ color: 'var(--ink-3)', fontSize: 14, lineHeight: 1 }}>×</span>
          </div>
        );
      })}
    </div>
  );
}
