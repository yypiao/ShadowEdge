import { create } from 'zustand';
import type { BrowserProfile, ProfileGroup, ProfileProxyStatus, ProxyCredential, ProxyHealth, RpaRun } from '@shadowedge/core';

export interface Toast {
  id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type SidebarTab = 'profiles' | 'proxies' | 'accounts' | 'rpa' | 'team' | 'audit' | 'settings';

export type NotificationResource = {
  type: 'proxy';
  id: string;
};

export interface ToastOptions {
  source?: SidebarTab;
  resource?: NotificationResource;
}

export interface AppNotification extends Toast {
  createdAt: string;
  read: boolean;
  source: SidebarTab;
  resource?: NotificationResource;
}

export const MAX_SESSION_NOTIFICATIONS = 50;

interface AppState {
  version: string;
  profiles: BrowserProfile[];
  groups: ProfileGroup[];
  proxies: ProxyCredential[];
  proxyHealth: Record<string, ProxyHealth>;
  proxyLatency: Record<string, ProxyHealth>;
  proxyRoutes: Record<string, ProfileProxyStatus>;
  rpaRuns: RpaRun[];
  sidebar: SidebarTab;
  proxyFocus: { proxyId: string; seq: number } | null;
  toasts: Toast[];
  notifications: AppNotification[];
  setSidebar: (tab: SidebarTab) => void;
  requestProxyFocus: (proxyId: string) => void;
  clearProxyFocus: () => void;
  setProfiles: (profiles: BrowserProfile[]) => void;
  setGroups: (groups: ProfileGroup[]) => void;
  setProxies: (proxies: ProxyCredential[]) => void;
  setProxyHealth: (health: ProxyHealth) => void;
  setProxyLatency: (health: ProxyHealth) => void;
  clearProxyHealth: (proxyId: string) => void;
  setProxyRoute: (status: ProfileProxyStatus) => void;
  setRpaRuns: (runs: RpaRun[]) => void;
  mergeRpaRuns: (runs: RpaRun[]) => void;
  toast: (level: Toast['level'], message: string, options?: ToastOptions) => void;
  dismissToast: (id: number) => void;
  markNotificationRead: (id: number) => void;
  markAllNotificationsRead: () => void;
  clearNotifications: () => void;
  clearRpaRun: (id: string) => void;
}

let toastSeq = 0;
let proxyFocusSeq = 0;

export const useStore = create<AppState>((set, get) => ({
  version: '0.1.0',
  profiles: [],
  groups: [],
  proxies: [],
  proxyHealth: {},
  proxyLatency: {},
  proxyRoutes: {},
  rpaRuns: [],
  sidebar: 'profiles',
  proxyFocus: null,
  toasts: [],
  notifications: [],
  setSidebar: (sidebar) => set({ sidebar }),
  requestProxyFocus: (proxyId) => {
    proxyFocusSeq += 1;
    set({ proxyFocus: { proxyId, seq: proxyFocusSeq } });
  },
  clearProxyFocus: () => set({ proxyFocus: null }),
  setProfiles: (profiles) => set({ profiles }),
  setGroups: (groups) => set({ groups }),
  setProxies: (proxies) => set({ proxies }),
  setProxyHealth: (health) => set((state) => ({
    proxyHealth: { ...state.proxyHealth, [health.proxyId]: health },
    proxyLatency: { ...state.proxyLatency, [health.proxyId]: health },
  })),
  setProxyLatency: (health) =>
    set((state) => ({ proxyLatency: { ...state.proxyLatency, [health.proxyId]: health } })),
  clearProxyHealth: (proxyId) => set((state) => {
    const next = { ...state.proxyHealth };
    const nextLatency = { ...state.proxyLatency };
    delete next[proxyId];
    delete nextLatency[proxyId];
    return { proxyHealth: next, proxyLatency: nextLatency };
  }),
  setProxyRoute: (status) =>
    set((state) => ({ proxyRoutes: { ...state.proxyRoutes, [status.profileId]: status } })),
  setRpaRuns: (runs) => {
    const previousActive = new Set(get().rpaRuns
      .filter((run) => run.status === 'queued' || run.status === 'running')
      .map((run) => run.id));
    const newlyFailed = runs.filter((run) => run.status === 'failed' && previousActive.has(run.id));
    set({ rpaRuns: runs });
    if (newlyFailed.length > 0) {
      const message = newlyFailed.length === 1
        ? '1 个 RPA 任务运行失败，可前往自动化页查看原因'
        : `${newlyFailed.length} 个 RPA 任务运行失败，可前往自动化页查看原因`;
      get().toast('error', message, { source: 'rpa' });
    }
  },
  mergeRpaRuns: (incoming) => {
    if (incoming.length === 0) return;
    const incomingIds = new Set(incoming.map((run) => run.id));
    get().setRpaRuns([
      ...incoming,
      ...get().rpaRuns.filter((run) => !incomingIds.has(run.id)),
    ].slice(0, 100));
  },
  toast: (level, message, options) => {
    toastSeq += 1;
    const id = toastSeq;
    const source = options?.source ?? get().sidebar;
    const notification: AppNotification = {
      id, level, message, createdAt: new Date().toISOString(), read: false, source,
      resource: options?.resource,
    };
    set((state) => ({
      toasts: [
        ...state.toasts.filter((toast) => toast.message !== message || toast.level !== level),
        { id, level, message },
      ].slice(-3),
      // 只保留本次会话最近的消息，避免长期保存可能包含业务名称的错误详情。
      notifications: [notification, ...state.notifications].slice(0, MAX_SESSION_NOTIFICATIONS),
    }));
    setTimeout(() => {
      useStore.getState().dismissToast(id);
    }, 5000);
  },
  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
  markNotificationRead: (id) => set((state) => ({
    notifications: state.notifications.map((item) => item.id === id && !item.read
      ? { ...item, read: true }
      : item),
  })),
  markAllNotificationsRead: () => set((state) => ({
    notifications: state.notifications.every((item) => item.read)
      ? state.notifications
      : state.notifications.map((item) => ({ ...item, read: true })),
  })),
  clearNotifications: () => set({ notifications: [] }),
  clearRpaRun: (id) => set((state) => ({ rpaRuns: state.rpaRuns.filter((r) => r.id !== id) })),
}));

export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    .replace(/^ShadowEdgeError:\s*/, '');
}

/** 统一把 IPC 错误转成 toast，避免每个页面各写一套 try/catch 样板。 */
export function toastError(error: unknown, options?: ToastOptions): void {
  useStore.getState().toast('error', errorMessage(error), options);
}
