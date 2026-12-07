import { create } from 'zustand';
import type { BrowserProfile, ProfileGroup, ProfileProxyStatus, ProxyCredential, ProxyHealth, RpaRun } from '@shadowedge/core';

export interface Toast {
  id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface AppNotification extends Toast {
  createdAt: string;
  read: boolean;
}

export const MAX_SESSION_NOTIFICATIONS = 50;

interface AppState {
  version: string;
  profiles: BrowserProfile[];
  groups: ProfileGroup[];
  proxies: ProxyCredential[];
  proxyHealth: Record<string, ProxyHealth>;
  proxyRoutes: Record<string, ProfileProxyStatus>;
  rpaRuns: RpaRun[];
  sidebar: 'profiles' | 'proxies' | 'accounts' | 'rpa' | 'team' | 'audit' | 'settings';
  toasts: Toast[];
  notifications: AppNotification[];
  setSidebar: (tab: AppState['sidebar']) => void;
  setProfiles: (profiles: BrowserProfile[]) => void;
  setGroups: (groups: ProfileGroup[]) => void;
  setProxies: (proxies: ProxyCredential[]) => void;
  setProxyHealth: (health: ProxyHealth) => void;
  clearProxyHealth: (proxyId: string) => void;
  setProxyRoute: (status: ProfileProxyStatus) => void;
  toast: (level: Toast['level'], message: string) => void;
  dismissToast: (id: number) => void;
  markAllNotificationsRead: () => void;
  clearNotifications: () => void;
  clearRpaRun: (id: string) => void;
}

let toastSeq = 0;

export const useStore = create<AppState>((set) => ({
  version: '0.1.0',
  profiles: [],
  groups: [],
  proxies: [],
  proxyHealth: {},
  proxyRoutes: {},
  rpaRuns: [],
  sidebar: 'profiles',
  toasts: [],
  notifications: [],
  setSidebar: (sidebar) => set({ sidebar }),
  setProfiles: (profiles) => set({ profiles }),
  setGroups: (groups) => set({ groups }),
  setProxies: (proxies) => set({ proxies }),
  setProxyHealth: (health) =>
    set((state) => ({ proxyHealth: { ...state.proxyHealth, [health.proxyId]: health } })),
  clearProxyHealth: (proxyId) => set((state) => {
    const next = { ...state.proxyHealth };
    delete next[proxyId];
    return { proxyHealth: next };
  }),
  setProxyRoute: (status) =>
    set((state) => ({ proxyRoutes: { ...state.proxyRoutes, [status.profileId]: status } })),
  toast: (level, message) => {
    toastSeq += 1;
    const id = toastSeq;
    const notification: AppNotification = {
      id, level, message, createdAt: new Date().toISOString(), read: false,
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
export function toastError(error: unknown): void {
  useStore.getState().toast('error', errorMessage(error));
}
