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

const STORAGE_TOKENS_KEY = 'juejie_cloud_tokens_v1';
const STORAGE_THEME_KEY = 'juejie_theme_mode_v1';

function loadSavedTokens(): AuthTokenBundle | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_TOKENS_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as AuthTokenBundle;
    return parsed?.accessToken && parsed?.session?.user?.id ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function loadSavedTheme(): ThemeMode {
  try {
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
  layout: 'card',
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

export const cloudApi = new CloudApiClient({
  getBaseUrl: () => useConsoleStore.getState().apiBaseUrl,
  getTokens: () => useConsoleStore.getState().tokens,
  getScope: () => useConsoleStore.getState().scope,
  onTokensUpdated: (tokens) => useConsoleStore.getState().setTokens(tokens),
  onSessionExpired: () => {
    useConsoleStore.getState().clearAuth();
    useConsoleStore.getState().pushToast('warn', '云端登录态已过期，请重新登录');
  },
});
