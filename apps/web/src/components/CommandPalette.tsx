import { useEffect, useMemo, useRef, useState } from 'react';
import type { CloudProfile } from '@shadowedge/core';
import { useConsoleStore } from '../store.js';

interface CommandPaletteProps {
  onLaunchProfile: (profile: CloudProfile) => void;
  onFocusProfile: (profileId: string) => void;
  onStopAll: () => void;
  onOpenCreateProfile: () => void;
  onOpenPurchaseDevice: () => void;
}

interface PaletteItem {
  id: string;
  title: string;
  sub: string;
  badge: string;
  run: (openDrawer?: boolean) => void;
}

export function CommandPalette({
  onLaunchProfile,
  onFocusProfile,
  onStopAll,
  onOpenCreateProfile,
  onOpenPurchaseDevice,
}: CommandPaletteProps) {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    profiles,
    runtimeByProfile,
    selectProfile,
    setManagePage,
    setPillar,
    toggleTheme,
    refreshCloudData,
  } = useConsoleStore();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!commandPaletteOpen) return;
    setQuery('');
    setActiveIndex(0);
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setCommandPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onGlobalKeyDown);
    };
  }, [commandPaletteOpen, setCommandPaletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const profileItems: PaletteItem[] = profiles.map((p) => {
      const rt = runtimeByProfile[p.id];
      const running = rt?.status === 'running';
      return {
        id: `profile:${p.id}`,
        title: p.name,
        sub: `${p.platformTag ?? '通用环境'} · ${p.fingerprint.timezone} · ${running ? '运行中（回车聚焦窗口）' : '待命（回车启动隔离设备）'}`,
        badge: running ? '聚焦' : '启动',
        run: (openDrawer) => {
          setManagePage('profiles');
          if (openDrawer) {
            selectProfile(p.id);
          } else if (running) {
            onFocusProfile(p.id);
          } else {
            onLaunchProfile(p);
          }
        },
      };
    });

    const systemCommands: PaletteItem[] = [
      {
        id: 'cmd:purchase-device',
        title: '> 购买平台托管设备',
        sub: '一键选购独享静态住宅 / 跨境双跳专线托管设备',
        badge: 'BUY',
        run: () => onOpenPurchaseDevice(),
      },
      {
        id: 'cmd:create-profile',
        title: '> 创建自定义隔离设备',
        sub: '自由配置前置代理、L1 主链 / L2 备链与确定性指纹 DNA',
        badge: 'NEW',
        run: () => onOpenCreateProfile(),
      },
      {
        id: 'cmd:refresh',
        title: '> 刷新云端资产与租约状态',
        sub: '同步云端最新设备、代理与租约数据',
        badge: 'SYNC',
        run: () => void refreshCloudData(),
      },
      {
        id: 'cmd:stop-all',
        title: '> 安全停止所有本机运行中的隔离设备',
        sub: '依次捕获加密登录态快照并释放云端租约',
        badge: 'STOP',
        run: () => onStopAll(),
      },
      {
        id: 'cmd:theme',
        title: '> 切换黑曜石暗黑 / 精密浅色主题',
        sub: '实时切换控制台配色并自动保存偏好',
        badge: 'THEME',
        run: () => toggleTheme(),
      },
      {
        id: 'cmd:proxies',
        title: '> 前往：代理管理',
        sub: '管理前置中转节点、主/备出口代理与平台托管节点',
        badge: 'NAV',
        run: () => setManagePage('proxies'),
      },
      {
        id: 'cmd:agent',
        title: '> 前往：AI Agent 自动化引擎',
        sub: '管理云端 RPA 工作流与本地 CDP 执行',
        badge: 'NAV',
        run: () => setPillar('agent'),
      },
    ];

    const all = [...profileItems, ...systemCommands];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (item) => item.title.toLowerCase().includes(q) || item.sub.toLowerCase().includes(q),
    );
  }, [
    profiles,
    runtimeByProfile,
    query,
    setManagePage,
    setPillar,
    selectProfile,
    onFocusProfile,
    onLaunchProfile,
    onOpenCreateProfile,
    onOpenPurchaseDevice,
    onStopAll,
    refreshCloudData,
    toggleTheme,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!commandPaletteOpen) return null;

  return (
    <div
      className="overlay-center"
      role="dialog"
      aria-modal="true"
      aria-label="全局极速指挥框"
      onClick={() => setCommandPaletteOpen(false)}
    >
      <div
        className="glass-panel modal-card"
        style={{ borderColor: 'rgba(56,189,248,0.38)' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setCommandPaletteOpen(false);
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
          } else if (e.key === 'Enter' && items[activeIndex]) {
            e.preventDefault();
            const chosen = items[activeIndex];
            setCommandPaletteOpen(false);
            chosen.run(e.metaKey || e.ctrlKey);
          }
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '13px 16px',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <span className="mono" style={{ color: 'var(--cyan)', fontWeight: 700 }}>⌘</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入设备名、代理、时区、或 > 执行全局命令…"
            style={{ flex: 1, border: 0, background: 'transparent', outline: 'none', fontSize: 13 }}
          />
          <kbd className="kbd mono">ESC</kbd>
        </div>

        <div style={{ maxHeight: 340, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {items.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
              未找到匹配的店铺或指令
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setCommandPaletteOpen(false);
                  item.run(false);
                }}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '9px 12px',
                  borderRadius: 10,
                  textAlign: 'left',
                  border: idx === activeIndex ? '1px solid rgba(56,189,248,0.36)' : '1px solid transparent',
                  background: idx === activeIndex ? 'var(--cyan-soft)' : 'transparent',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{item.title}</div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                    {item.sub}
                  </div>
                </div>
                <span className="badge badge-cyan mono">{item.badge}</span>
              </button>
            ))
          )}
        </div>

        <div
          className="mono"
          style={{
            padding: '8px 14px',
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--ink-3)',
          }}
        >
          <span>↑↓ 选择 · ENTER 执行 · ⌘ENTER 打开检查器</span>
          <span style={{ color: 'var(--cyan)' }}>COMMAND DECK</span>
        </div>
      </div>
    </div>
  );
}
