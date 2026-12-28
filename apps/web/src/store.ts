import { create } from 'zustand';
import { isShadowEdgeError } from '@shadowedge/core/errors';
import type {
  CloudAccount,
  CloudAuditEvent,
  CloudOwnerScope,
  CloudProfile,
  CloudProfileGroup,
  CloudProfileLease,
  CloudProxy,
  CloudRpaWorkflow,
  LaunchTelemetryStage,
  LocalBridgeCapabilities,
  LocalMigrationSummary,
  OrganizationCurrentResult,
  ProfileHealthCheckReport,
  ProfileProxyStatus,
  Uuid,
} from '@shadowedge/core';
import { CloudApiClient, type AuthTokenBundle } from './lib/cloud-client.js';
import { getLocalBridge, resolveDefaultApiBaseUrl } from './lib/bridge.js';

export type ThemeMode = 'obsidian' | 'daylight';
export type PillarKey = 'manage' | 'plugins' | 'agent';
export type ManagePageKey = 'profiles' | 'proxies' | 'team' | 'audit' | 'billing';

export interface ProfileRuntimeState {
  status: 'idle' | 'launching' | 'running' | 'error';
  stage?: LaunchTelemetryStage;
  stageStatus?: 'running' | 'passed' | 'failed';
  detail?: string;
  exitIp?: string;
  leaseExpiresAt?: string;
  configOutdated?: boolean;
  proxyStatus?: ProfileProxyStatus;
  stateSyncStatus?: 'uploading' | 'synced' | 'queued_offline' | 'error';
}

export interface ToastMessage {
  id: string;
  level: 'info' | 'ok' | 'warn' | 'error';
  message: string;
}

export interface BatchHealthCheckState {
  running: boolean;
  done: number;
  total: number;
  healthy: number;
  degraded: number;
  unhealthy: number;
  failed: number;
  cancelled: boolean;
  finishedAt?: string;
}

const STORAGE_TOKENS_KEY = 'juejie_cloud_tokens_v1';
const STORAGE_THEME_KEY = 'juejie_theme_mode_v1';

let batchCheckCancelRequested = false;

function parseEcoJwt(token: string): { sub?: string; email?: string } {
  try {
    const part = token.split('.')[1];
    if (!part) return {};
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return {
      sub: typeof json?.sub === 'string' ? json.sub : undefined,
      email: typeof json?.email === 'string' ? json.email : undefined,
    };
  } catch {
    return {};
  }
}

function loadEmbeddedEcoTokens(): AuthTokenBundle | undefined {
  try {
    const rawHash = window.location.hash.replace(/^#/, '');
    if (rawHash && rawHash.includes('eco_token=')) {
      const hp = new URLSearchParams(rawHash);
      const token = hp.get('eco_token') || '';
      const ws = hp.get('eco_ws') || '';
      const email = hp.get('eco_email') || '';
      if (token) localStorage.setItem('eco_access_token', token);
      if (ws) localStorage.setItem('eco_active_workspace_id', ws);
      if (email) localStorage.setItem('eco_user_email', email);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    const isEmbed =
      new URLSearchParams(window.location.search).get('embed') === '1' ||
      sessionStorage.getItem('shadowedge_embed_mode') === '1';
    const ecoToken = localStorage.getItem('eco_access_token') || '';
    if (!isEmbed && !ecoToken) return undefined;
    if (!ecoToken && !isEmbed) return undefined;
    const claims = parseEcoJwt(ecoToken);
    const userId = claims.sub || 'eco-embedded-user';
    const email = claims.email || localStorage.getItem('eco_user_email') || 'user@eco.local';
    const displayName = email.split('@')[0] || '工作台用户';
    const wsId = localStorage.getItem('eco_active_workspace_id') || userId;
    const now = new Date().toISOString();
    return {
      accessToken: ecoToken || 'eco-embedded-session',
      refreshToken: '',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      session: {
        user: {
          id: userId,
          email,
          displayName,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
        workspace: {
          id: wsId,
          userId,
          name: `${displayName} 空间`,
          createdAt: now,
          updatedAt: now,
        },
      },
    } as unknown as AuthTokenBundle;
  } catch {
    return undefined;
  }
}

function loadSavedTokens(): AuthTokenBundle | undefined {
  // If parent LankunShell passed a fresh #eco_token= in hash, always prefer it over any stale saved token.
  try {
    if (window.location.hash && window.location.hash.includes('eco_token=')) {
      const freshEco = loadEmbeddedEcoTokens();
      if (freshEco) return freshEco;
    }
  } catch {
    // ignore
  }
  try {
    const raw = localStorage.getItem(STORAGE_TOKENS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as AuthTokenBundle;
      if (parsed?.accessToken && parsed?.session?.user?.id) return parsed;
    }
  } catch {
    // ignore
  }
  return loadEmbeddedEcoTokens();
}

function loadSavedTheme(): ThemeMode {
  try {
    const isEmbed =
      new URLSearchParams(window.location.search).get('embed') === '1' ||
      sessionStorage.getItem('shadowedge_embed_mode') === '1';
    if (isEmbed) return 'daylight';
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    return saved === 'daylight' ? 'daylight' : 'obsidian';
  } catch {
    return 'obsidian';
  }
}

export function formatError(error: unknown): string {
  if (isShadowEdgeError(error)) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

interface ConsoleStore {
  apiBaseUrl: string;
  theme: ThemeMode;
  tokens?: AuthTokenBundle;
  scope?: CloudOwnerScope;
  organization?: OrganizationCurrentResult;
  capabilities?: LocalBridgeCapabilities;
  migrationSummary?: LocalMigrationSummary;

  pillar: PillarKey;
  managePage: ManagePageKey;
  layout: 'card' | 'table';
  filter: 'all' | 'running' | 'warn' | 'locked' | 'trash';
  searchQuery: string;
  selectedProfileId?: Uuid;
  commandPaletteOpen: boolean;
  loadingData: boolean;
  loadError?: string;

  profiles: CloudProfile[];
  groups: CloudProfileGroup[];
  proxies: CloudProxy[];
  accounts: CloudAccount[];
  workflows: CloudRpaWorkflow[];
  leases: CloudProfileLease[];
  auditEvents: CloudAuditEvent[];
  runtimeByProfile: Record<Uuid, ProfileRuntimeState>;
  healthCheckByProfile: Record<Uuid, ProfileHealthCheckReport>;
  checkingProfileIds: Record<Uuid, boolean>;
  batchHealthCheck?: BatchHealthCheckState;
  toasts: ToastMessage[];

  setApiBaseUrl: (url: string) => void;
  toggleTheme: () => void;
  setPillar: (pillar: PillarKey) => void;
  setManagePage: (page: ManagePageKey) => void;
  setLayout: (layout: 'card' | 'table') => void;
  setFilter: (filter: ConsoleStore['filter']) => void;
  setSearchQuery: (query: string) => void;
  selectProfile: (id?: Uuid) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setCapabilities: (cap?: LocalBridgeCapabilities) => void;
  setMigrationSummary: (summary?: LocalMigrationSummary) => void;

  setTokens: (tokens: AuthTokenBundle) => void;
  setScope: (scope: CloudOwnerScope) => void;
  clearAuth: () => void;
  pushToast: (level: ToastMessage['level'], message: string) => void;
  dismissToast: (id: string) => void;
  patchRuntime: (profileId: Uuid, patch: Partial<ProfileRuntimeState>) => void;
  checkProfileHealth: (profileId: Uuid, options?: { silent?: boolean }) => Promise<ProfileHealthCheckReport | undefined>;
  checkProfilesHealthBatch: (profileIds: Uuid[]) => Promise<void>;
  cancelBatchHealthCheck: () => void;
  clearBatchHealthSummary: () => void;
  refreshCloudData: () => Promise<void>;
}

const initialTheme = loadSavedTheme();
if (typeof document !== 'undefined') {
  document.documentElement.dataset.theme = initialTheme;
}

const initialTokens = loadSavedTokens();
const initialScope: CloudOwnerScope | undefined = initialTokens
  ? { ownerType: 'personal', ownerId: initialTokens.session.workspace.id }
  : undefined;

export const useConsoleStore = create<ConsoleStore>((set, get) => ({
  apiBaseUrl: resolveDefaultApiBaseUrl(),
  theme: initialTheme,
  tokens: initialTokens,
  scope: initialScope,
  pillar: 'manage',
  managePage: 'profiles',
  layout: 'table',
  filter: 'all',
  searchQuery: '',
  commandPaletteOpen: false,
  loadingData: false,
  profiles: [],
  groups: [],
  proxies: [],
  accounts: [],
  workflows: [],
  leases: [],
  auditEvents: [],
  runtimeByProfile: {},
  healthCheckByProfile: {},
  checkingProfileIds: {},
  toasts: [],

  setApiBaseUrl: (url) => {
    const cleaned = url.trim().replace(/\/+$/, '');
    localStorage.setItem('juejie_api_base_url', cleaned);
    set({ apiBaseUrl: cleaned });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === 'obsidian' ? 'daylight' : 'obsidian';
    localStorage.setItem(STORAGE_THEME_KEY, next);
    document.documentElement.dataset.theme = next;
    set({ theme: next });
  },

  setPillar: (pillar) => set({ pillar }),
  setManagePage: (managePage) => set({ pillar: 'manage', managePage }),
  setLayout: (layout) => set({ layout }),
  setFilter: (filter) => set({ filter }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  selectProfile: (selectedProfileId) => set({ selectedProfileId }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  setCapabilities: (capabilities) => set({ capabilities }),
  setMigrationSummary: (migrationSummary) => set({ migrationSummary }),

  setTokens: (tokens) => {
    localStorage.setItem(STORAGE_TOKENS_KEY, JSON.stringify(tokens));
    const currentScope = get().scope;
    const scope: CloudOwnerScope =
      currentScope ?? { ownerType: 'personal', ownerId: tokens.session.workspace.id };
    set({ tokens, scope });
    const bridge = getLocalBridge();
    if (bridge) {
      void bridge
        .invoke('runtime:syncAuthSession', {
          apiBaseUrl: get().apiBaseUrl,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          session: tokens.session,
          ownerScope: scope,
        })
        .catch(() => undefined);
    }
  },

  setScope: (scope) => {
    set({ scope });
    const tokens = get().tokens;
    const bridge = getLocalBridge();
    if (bridge && tokens) {
      void bridge
        .invoke('runtime:syncAuthSession', {
          apiBaseUrl: get().apiBaseUrl,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          session: tokens.session,
          ownerScope: scope,
        })
        .catch(() => undefined);
    }
    void get().refreshCloudData();
  },

  clearAuth: () => {
    localStorage.removeItem(STORAGE_TOKENS_KEY);
    set({
      tokens: undefined,
      scope: undefined,
      organization: undefined,
      profiles: [],
      groups: [],
      proxies: [],
      accounts: [],
      workflows: [],
      leases: [],
      auditEvents: [],
      healthCheckByProfile: {},
      checkingProfileIds: {},
      batchHealthCheck: undefined,
      selectedProfileId: undefined,
    });
  },

  pushToast: (level, message) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, level, message }] }));
    setTimeout(() => get().dismissToast(id), 3600);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  patchRuntime: (profileId, patch) =>
    set((s) => {
      const prev: ProfileRuntimeState = s.runtimeByProfile[profileId] ?? { status: 'idle' };
      return {
        runtimeByProfile: {
          ...s.runtimeByProfile,
          [profileId]: { ...prev, ...patch },
        },
      };
    }),

  checkProfileHealth: async (
    profileId,
    options,
  ): Promise<ProfileHealthCheckReport | undefined> => {
    const bridge = getLocalBridge();
    if (!bridge) {
      if (!options?.silent) {
        get().pushToast('warn', '纯网页模式无法执行本地多跳出口实测，请在客户端内打开使用一键检测');
      }
      return undefined;
    }
    if (get().checkingProfileIds[profileId]) return undefined;
    set((s) => ({
      checkingProfileIds: { ...s.checkingProfileIds, [profileId]: true },
    }));
    try {
      const ticket = await cloudApi.issueProfileHealthCheckTicket(profileId);
      const report = await bridge.invoke('profile:healthCheck', {
        profileId,
        checkTicket: ticket.checkTicket,
      });
      set((s) => ({
        healthCheckByProfile: { ...s.healthCheckByProfile, [profileId]: report },
      }));
      if (!options?.silent) {
        const profile = get().profiles.find((p) => p.id === profileId);
        const name = profile?.name ?? profileId;
        if (report.status === 'healthy') {
          get().pushToast('ok', `「${name}」${report.summary}`);
        } else if (report.status === 'degraded') {
          get().pushToast('warn', `「${name}」存在告警：${report.summary}`);
        } else {
          get().pushToast('error', `「${name}」检测异常：${report.summary}`);
        }
        // 静默同步云端代理最新延迟/出口 IP
        void cloudApi
          .listProxies()
          .then((proxies) => set({ proxies }))
          .catch(() => undefined);
      }
      return report;
    } catch (error) {
      if (!options?.silent) {
        get().pushToast('error', `设备检测失败：${formatError(error)}`);
      }
      throw error;
    } finally {
      set((s) => {
        const next = { ...s.checkingProfileIds };
        delete next[profileId];
        return { checkingProfileIds: next };
      });
    }
  },

  checkProfilesHealthBatch: async (profileIds) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      get().pushToast('warn', '纯网页模式无法执行本地多跳出口实测，请在客户端内打开使用一键检测');
      return;
    }
    if (get().batchHealthCheck?.running) return;
    const uniqueIds = Array.from(new Set(profileIds));
    if (uniqueIds.length === 0) {
      get().pushToast('info', '当前列表没有可检测的设备');
      return;
    }

    batchCheckCancelRequested = false;
    set({
      batchHealthCheck: {
        running: true,
        done: 0,
        total: uniqueIds.length,
        healthy: 0,
        degraded: 0,
        unhealthy: 0,
        failed: 0,
        cancelled: false,
      },
    });

    const concurrency = Math.min(3, uniqueIds.length);
    let cursor = 0;

    const worker = async () => {
      while (!batchCheckCancelRequested) {
        const idx = cursor++;
        if (idx >= uniqueIds.length) break;
        const pid = uniqueIds[idx]!;
        try {
          const report = await get().checkProfileHealth(pid, { silent: true });
          set((s) => {
            const cur = s.batchHealthCheck;
            if (!cur) return {};
            return {
              batchHealthCheck: {
                ...cur,
                done: cur.done + 1,
                healthy: cur.healthy + (report?.status === 'healthy' ? 1 : 0),
                degraded: cur.degraded + (report?.status === 'degraded' ? 1 : 0),
                unhealthy: cur.unhealthy + (report?.status === 'unhealthy' ? 1 : 0),
              },
            };
          });
        } catch {
          set((s) => {
            const cur = s.batchHealthCheck;
            if (!cur) return {};
            return {
              batchHealthCheck: {
                ...cur,
                done: cur.done + 1,
                failed: cur.failed + 1,
              },
            };
          });
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const cancelled = batchCheckCancelRequested;
    set((s) => ({
      batchHealthCheck: s.batchHealthCheck
        ? {
            ...s.batchHealthCheck,
            running: false,
            cancelled,
            finishedAt: new Date().toISOString(),
          }
        : undefined,
    }));

    const finalState = get().batchHealthCheck;
    if (finalState) {
      const prefix = cancelled ? '一键检测已取消' : '一键检测完成';
      const summary = `${prefix}（${finalState.done}/${finalState.total}）：正常 ${finalState.healthy}，告警 ${finalState.degraded}，异常 ${finalState.unhealthy}${finalState.failed > 0 ? `，调用失败 ${finalState.failed}` : ''}`;
      const level =
        finalState.unhealthy > 0 || finalState.failed > 0
          ? 'error'
          : finalState.degraded > 0 || cancelled
            ? 'warn'
            : 'ok';
      get().pushToast(level, summary);
    }

    // 同步代理池中的最新实测健康数据
    void cloudApi
      .listProxies()
      .then((proxies) => set({ proxies }))
      .catch(() => undefined);
  },

  cancelBatchHealthCheck: () => {
    batchCheckCancelRequested = true;
    set((s) => ({
      batchHealthCheck: s.batchHealthCheck
        ? { ...s.batchHealthCheck, cancelled: true }
        : undefined,
    }));
  },

  clearBatchHealthSummary: () => {
    if (get().batchHealthCheck?.running) return;
    set({ batchHealthCheck: undefined });
  },

  refreshCloudData: async () => {
    if (!get().tokens) return;
    set({ loadingData: true, loadError: undefined });
    try {
      const view = get().filter === 'trash' ? 'trash' : 'active';
      const [profiles, groups, proxies, accounts, workflows, leases, auditEvents, org] =
        await Promise.all([
          cloudApi.listProfiles(view),
          cloudApi.listGroups(),
          cloudApi.listProxies(),
          cloudApi.listAccounts(),
          cloudApi.listRpaWorkflows(),
          cloudApi.listActiveLeases(),
          cloudApi.listAuditEvents(60),
          cloudApi.getCurrentOrganization().catch(() => undefined),
        ]);
      set({
        profiles,
        groups,
        proxies,
        accounts,
        workflows,
        leases,
        auditEvents,
        organization: org,
        loadingData: false,
      });

      const bridge = getLocalBridge();
      if (bridge) {
        const active = await bridge.invoke('runtime:listActive').catch(() => []);
        const runtimeMap: Record<Uuid, ProfileRuntimeState> = {};
        for (const item of active) {
          runtimeMap[item.profileId] = {
            status: item.status,
            stage: item.stage,
            exitIp: item.exitIp,
            leaseExpiresAt: item.leaseExpiresAt,
            configOutdated: item.configOutdated,
            proxyStatus: item.proxyStatus,
          };
        }
        set({ runtimeByProfile: runtimeMap });
      }
    } catch (error) {
      set({ loadingData: false, loadError: formatError(error) });
    }
  },
}));

export const cloudApi: CloudApiClient = new CloudApiClient({
  getBaseUrl: () => useConsoleStore.getState().apiBaseUrl,
  getTokens: () => useConsoleStore.getState().tokens,
  getScope: () => useConsoleStore.getState().scope,
  onTokensUpdated: (tokens) => useConsoleStore.getState().setTokens(tokens),
  onSessionExpired: () => {
    useConsoleStore.getState().clearAuth();
    useConsoleStore.getState().pushToast('warn', '云端登录态已过期，请重新登录');
  },
});
