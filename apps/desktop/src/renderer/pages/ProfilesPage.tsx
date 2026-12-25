import { useEffect, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';
import { FREE_CUSTOM_PROFILE_LIMIT } from '@shadowedge/core/profile-provisioning';
import type {
  BrowserProfile,
  ErrorPayload,
  PlatformPolicy,
  ProfileClearCacheScope,
  ProfileProxyChainStatus,
  Result,
} from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { Icon } from '../components/Icon.js';
import { ProfileInstanceIcon } from '../components/ProfileAppearanceEditor.js';
import { CreateProfileDialog } from '../components/CreateProfileDialog.js';
import { BatchImportStoresDialog } from '../components/BatchImportStoresDialog.js';
import { StoreGovernanceDialog } from '../components/StoreGovernanceDialog.js';
import { KernelUpgradeDialog } from '../components/KernelUpgradeDialog.js';
import { EditProfileDialog } from '../components/EditProfileDialog.js';
import { BatchEditDialog } from '../components/BatchEditDialog.js';
import { ProfileBackupDialog } from '../components/ProfileBackupDialog.js';
import { ProfileTable } from '../components/ProfileTable.js';
import { ProfilePagination } from '../components/ProfilePagination.js';
import { ProfileSelectionBar } from '../components/ProfileSelectionBar.js';
import { ProfileColumnSettingsDialog } from '../components/ProfileColumnSettingsDialog.js';
import { ProfileViewBar } from '../components/ProfileViewBar.js';
import { ProfileViewNameDialog } from '../components/ProfileViewNameDialog.js';
import { WorkspaceBackupDialog } from '../components/WorkspaceBackupDialog.js';
import { LoginStateVersionsDialog } from '../components/LoginStateVersionsDialog.js';
import { ProfileDownloadsDialog } from '../components/ProfileDownloadsDialog.js';
import { ProxyChainPanel } from '../components/ProxyChainPanel.js';
import { FingerprintProfileDialog } from '../components/FingerprintProfileDialog.js';
import { ProfileActionMenu } from '../components/ProfileActionMenu.js';
import { CloneProfileDialog } from '../components/CloneProfileDialog.js';
import { TransferProfileDialog } from '../components/TransferProfileDialog.js';
import { toastError, useStore } from '../store.js';
import { moveProfile, type ProfileDropPosition } from './profile-order.js';
import {
  initialProfileSortMode, parseProfileSortMode, PROFILE_SORT_LABELS, PROFILE_SORT_MODES,
  PROFILE_SORT_STORAGE_KEY, hasRecentUse, sortProfiles, type ProfileSortMode,
} from './profile-view-preferences.js';
import {
  EMPTY_PROFILE_FILTERS, MAX_SAVED_PROFILE_VIEWS, loadSavedProfileViews, persistSavedProfileViews,
  type ProfileFilters, type SavedProfileView,
} from './profile-filter-views.js';
import {
  matchesPlatformFilter, summarizePlatformFilters,
} from './profile-platform-filters.js';
import {
  initialProfileColumns, persistProfileColumns,
  type ProfileColumnPreferences,
} from './profile-table-preferences.js';
import {
  initialProfilePageSize, paginateProfiles, persistProfilePageSize,
  type ProfilePageSize,
} from './profile-pagination.js';

const STATUS_LABEL: Record<string, string> = {
  idle: '空闲', launching: '启动中', running: '运行中', error: '异常',
};

type ProfileLayout = 'cards' | 'table';
const PROFILE_LAYOUT_KEY = 'shadowedge:profile-layout';

function initialProfileLayout(): ProfileLayout {
  try {
    return window.localStorage.getItem(PROFILE_LAYOUT_KEY) === 'table' ? 'table' : 'cards';
  } catch {
    return 'cards';
  }
}

interface BatchFeedback {
  title: string;
  successCount: number;
  failures: Array<{ name: string; message: string }>;
  note?: string;
  heading?: string;
  warning?: boolean;
}

type ViewNameDialogState =
  | { mode: 'create'; filters: ProfileFilters; sortMode: ProfileSortMode; columns: ProfileColumnPreferences; pageSize: ProfilePageSize }
  | { mode: 'rename'; viewId: string };

function batchFailures<T>(
  results: Array<Result<T, ErrorPayload>>,
  targets: BrowserProfile[],
): BatchFeedback['failures'] {
  return results.flatMap((result, index) => result.ok ? [] : [{
    name: targets[index]?.name ?? `第 ${index + 1} 项`,
    message: result.error.message,
  }]);
}

export function ProfilesPage() {
  const { profiles, groups, proxies, proxyHealth, proxyRoutes, setProfiles, setGroups, setProxies } = useStore();
  const [creating, setCreating] = useState(false);
  const [batchImporting, setBatchImporting] = useState(false);
  const [governanceTarget, setGovernanceTarget] = useState<BrowserProfile | null>(null);
  const [kernels, setKernels] = useState<Record<string, string | undefined>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState<'launch' | 'close' | 'check' | null>(null);
  const [chainResults, setChainResults] = useState<Record<string, ProfileProxyChainStatus>>({});
  const [checkingIds, setCheckingIds] = useState<Set<string>>(new Set());
  const [pendingLaunches, setPendingLaunches] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ profile: BrowserProfile; focusFingerprint: boolean } | null>(null);
  const [cloning, setCloning] = useState<BrowserProfile | null>(null);
  const [transferring, setTransferring] = useState<BrowserProfile | null>(null);
  const [viewingFingerprint, setViewingFingerprint] = useState<BrowserProfile | null>(null);
  const [batchEditing, setBatchEditing] = useState(false);
  const [batchFeedback, setBatchFeedback] = useState<BatchFeedback | null>(null);
  const [upgrading, setUpgrading] = useState<BrowserProfile | null>(null);
  const [keyword, setKeyword] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [platformTagFilter, setPlatformTagFilter] = useState<string | null>(EMPTY_PROFILE_FILTERS.platformTag);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [recentOnly, setRecentOnly] = useState(false);
  const [view, setView] = useState<'active' | 'trash'>('active');
  const [layout, setLayout] = useState<ProfileLayout>(initialProfileLayout);
  const [sortMode, setSortMode] = useState<ProfileSortMode>(initialProfileSortMode);
  const [columns, setColumns] = useState<ProfileColumnPreferences>(initialProfileColumns);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<ProfilePageSize>(initialProfilePageSize);
  const [columnSettingsOpen, setColumnSettingsOpen] = useState(false);
  const [savedViewsState, setSavedViewsState] = useState(loadSavedProfileViews);
  const [viewNameDialog, setViewNameDialog] = useState<ViewNameDialogState | null>(null);
  const [favoritePending, setFavoritePending] = useState<Set<string>>(new Set());
  const [exportingInventory, setExportingInventory] = useState(false);
  const [trashProfiles, setTrashProfiles] = useState<BrowserProfile[]>([]);
  const [newGroupName, setNewGroupName] = useState('');
  const [policies, setPolicies] = useState<PlatformPolicy[]>([]);
  const [backup, setBackup] = useState<{ mode: 'export' | 'import'; profileId?: string } | null>(null);
  const [workspaceBackup, setWorkspaceBackup] = useState(false);
  const [stateVersions, setStateVersions] = useState<BrowserProfile | null>(null);
  const [downloadsProfile, setDownloadsProfile] = useState<BrowserProfile | null>(null);
  const profileRefreshRequest = useRef(0);
  const trashRefreshRequest = useRef(0);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ profileId: string; position: ProfileDropPosition } | null>(null);
  const [orderSaving, setOrderSaving] = useState(false);
  const orderSavingRef = useRef(false);
  const favoritePendingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set(
        [...current].filter((id) => profiles.some((profile) => profile.id === id)),
      );
      return next.size === current.size ? current : next;
    });
  }, [profiles]);

  useEffect(() => {
    window.shadowedge.api['platformPolicy:list'](undefined)
      .then((catalog) => setPolicies(catalog.policies)).catch(toastError);
  }, []);

  const changeLayout = (next: ProfileLayout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(PROFILE_LAYOUT_KEY, next);
    } catch {
      // 本地偏好无法持久化时，仅保留当前会话内的切换结果。
    }
  };

  const changeSortMode = (next: ProfileSortMode) => {
    setSortMode(next);
    setPage(1);
    try {
      window.localStorage.setItem(PROFILE_SORT_STORAGE_KEY, next);
    } catch {
      // 本地偏好无法持久化时，仅保留当前会话内的排序结果。
    }
  };

  const changeColumns = (next: ProfileColumnPreferences) => {
    setColumns(next);
    if (!persistProfileColumns(next)) {
      useStore.getState().toast('warn', '本地存储不可用，列设置仅保留在本次会话');
    }
  };

  const changePageSize = (next: ProfilePageSize) => {
    setPageSize(next);
    setPage(1);
    persistProfilePageSize(next);
  };

  const commitSavedViews = (next: SavedProfileView[]) => {
    const persisted = persistSavedProfileViews(next);
    setSavedViewsState({ views: next, issue: persisted ? null : 'unavailable' });
    if (!persisted) {
      useStore.getState().toast('warn', '本地存储不可用，视图仅保留在本次会话');
    }
  };

  const refresh = async () => {
    const request = ++profileRefreshRequest.current;
    const next = await window.shadowedge.api['profile:list'](undefined);
    if (request === profileRefreshRequest.current) setProfiles(next);
  };

  const refreshTrash = async () => {
    const request = ++trashRefreshRequest.current;
    const next = await window.shadowedge.api['profile:list']({ view: 'trash' });
    if (request === trashRefreshRequest.current) setTrashProfiles(next);
  };

  const refreshWorkspace = async () => {
    try {
      const [nextProfiles, nextGroups, nextProxies] = await Promise.all([
        window.shadowedge.api['profile:list'](undefined),
        window.shadowedge.api['profileGroup:list'](undefined),
        window.shadowedge.api['proxy:list'](undefined),
      ]);
      setProfiles(nextProfiles);
      setGroups(nextGroups);
      setProxies(nextProxies);
      setSelectedIds(new Set());
      setGroupFilter('');
      setTagFilter('');
      setPlatformTagFilter(EMPTY_PROFILE_FILTERS.platformTag);
      setKeyword('');
      setFavoritesOnly(false);
      setRecentOnly(false);
      setPage(1);
      setSelectedIds(new Set());
      await refreshTrash();
    } catch (error) {
      toastError(error);
    }
  };

  useEffect(() => { void refreshTrash(); }, []);

  const clearFilters = () => {
    setKeyword(EMPTY_PROFILE_FILTERS.keyword);
    setGroupFilter(EMPTY_PROFILE_FILTERS.groupId);
    setTagFilter(EMPTY_PROFILE_FILTERS.tag);
    setPlatformTagFilter(EMPTY_PROFILE_FILTERS.platformTag);
    setFavoritesOnly(EMPTY_PROFILE_FILTERS.favoritesOnly);
    setRecentOnly(EMPTY_PROFILE_FILTERS.recentOnly);
    setPage(1);
    setSelectedIds(new Set());
  };

  const applySavedView = (view: SavedProfileView) => {
    setKeyword(view.filters.keyword);
    setGroupFilter(view.filters.groupId);
    setTagFilter(view.filters.tag);
    setPlatformTagFilter(view.filters.platformTag);
    setFavoritesOnly(view.filters.favoritesOnly);
    setRecentOnly(view.filters.recentOnly);
    changeSortMode(view.sortMode);
    changeColumns(view.columns);
    changePageSize(view.pageSize);
    setPage(1);
    setSelectedIds(new Set());
  };

  const submitViewName = (name: string) => {
    if (!viewNameDialog) return;
    const views = savedViewsState.views;
    if (viewNameDialog.mode === 'create') {
      if (views.length >= MAX_SAVED_PROFILE_VIEWS) return;
      const view: SavedProfileView = {
        id: crypto.randomUUID(),
        name,
        filters: { ...viewNameDialog.filters },
        sortMode: viewNameDialog.sortMode,
        columns: { ...viewNameDialog.columns },
        pageSize: viewNameDialog.pageSize,
      };
      commitSavedViews([...views, view]);
      useStore.getState().toast('info', `已保存视图「${name}」`);
    } else {
      commitSavedViews(views.map((view) => view.id === viewNameDialog.viewId ? { ...view, name } : view));
      useStore.getState().toast('info', `视图已重命名为「${name}」`);
    }
    setViewNameDialog(null);
  };

  const deleteSavedView = (view: SavedProfileView) => {
    if (!window.confirm(`删除常用视图「${view.name}」吗？只会删除保存的筛选条件，不会删除环境。`)) return;
    commitSavedViews(savedViewsState.views.filter((candidate) => candidate.id !== view.id));
    useStore.getState().toast('info', `已删除视图「${view.name}」`);
  };

  const toggleFavorite = async (profile: BrowserProfile) => {
    if (favoritePendingRef.current.has(profile.id) || batchBusy !== null) return;
    const next = !profile.favorite;
    favoritePendingRef.current.add(profile.id);
    setFavoritePending((current) => new Set(current).add(profile.id));
    try {
      const updated = await window.shadowedge.api['profile:update']({
        id: profile.id, patch: { favorite: next },
      });
      setProfiles(useStore.getState().profiles.map((candidate) =>
        candidate.id === profile.id ? updated : candidate));
      useStore.getState().toast('info', next ? `已星标「${profile.name}」` : `已取消星标「${profile.name}」`);
    } catch (error) {
      toastError(error);
    } finally {
      favoritePendingRef.current.delete(profile.id);
      setFavoritePending((current) => {
        const nextSet = new Set(current);
        nextSet.delete(profile.id);
        return nextSet;
      });
    }
  };

  const createGroup = async () => {
    if (!newGroupName.trim()) return;
    try {
      await window.shadowedge.api['profileGroup:save']({ name: newGroupName });
      setGroups(await window.shadowedge.api['profileGroup:list'](undefined));
      setNewGroupName('');
      useStore.getState().toast('info', '环境分组已创建');
    } catch (error) {
      toastError(error);
    }
  };

  const deleteGroup = async () => {
    if (!groupFilter || !window.confirm('删除分组不会删除环境，组内环境将变为未分组。是否继续？')) return;
    try {
      await window.shadowedge.api['profileGroup:delete'](groupFilter);
      setGroups(await window.shadowedge.api['profileGroup:list'](undefined));
      setProfiles(await window.shadowedge.api['profile:list'](undefined));
      setGroupFilter('');
      setPage(1);
      setSelectedIds(new Set());
    } catch (error) {
      toastError(error);
    }
  };

  const remove = async (profile: BrowserProfile) => {
    if (!window.confirm(`将环境「${profile.name}」移入回收站吗？浏览器数据、账号凭据和登录态都会保留，之后可以恢复。`)) return;
    try {
      await window.shadowedge.api['profile:delete'](profile.id);
      setSelectedIds((current) => {
        const next = new Set(current);
        next.delete(profile.id);
        return next;
      });
      await Promise.all([refresh(), refreshTrash()]);
      useStore.getState().toast('info', `环境「${profile.name}」已移入回收站`);
    } catch (error) {
      toastError(error);
    }
  };

  const restore = async (profile: BrowserProfile) => {
    try {
      await window.shadowedge.api['profile:restore'](profile.id);
      await Promise.all([refresh(), refreshTrash()]);
      useStore.getState().toast('info', `环境「${profile.name}」已恢复`);
    } catch (error) { toastError(error); }
  };

  const deletePermanent = async (profile: BrowserProfile) => {
    if (!window.confirm(`永久删除环境「${profile.name}」吗？浏览器数据、账号凭据和登录态将被清除，此操作不可撤销。`)) return;
    try {
      await window.shadowedge.api['profile:deletePermanent'](profile.id);
      await refreshTrash();
      useStore.getState().toast('info', `环境「${profile.name}」已永久删除`);
    } catch (error) { toastError(error); }
  };

  const launch = async (profileId: string) => {
    setPendingLaunches((current) => new Set(current).add(profileId));
    try {
      const result = await window.shadowedge.api['profile:launch']({ profileId });
      setKernels((current) => ({ ...current, [profileId]: result.kernelUsed }));
      if (result.kernelUsed === 'patchright-chromium') {
        useStore.getState().toast('warn', '自研内核不可用，本次已明确回退 Patchright');
      }
    } catch (error) {
      toastError(error);
    } finally {
      setPendingLaunches((current) => {
        const next = new Set(current);
        next.delete(profileId);
        return next;
      });
    }
  };

  const openNotificationSettings = async (profileId: string) => {
    try {
      await window.shadowedge.api['profile:openNotificationSettings']({ profileId });
      useStore.getState().toast('info', '已打开网站通知设置，可按站点允许或禁止');
    } catch (error) {
      toastError(error);
    }
  };

  const exportProfileCookies = async (profile: BrowserProfile) => {
    try {
      const result = await window.shadowedge.api['profile:exportCookies'](profile.id);
      if (result.cookieCount === 0) {
        useStore.getState().toast('info', `窗口「${profile.name}」当前没有可导出的 Cookie`);
        return;
      }
      const blob = new Blob([result.cookiesJson], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `cookies-${profile.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      useStore.getState().toast('info', `已导出「${profile.name}」的 ${result.cookieCount} 条 Cookie`);
    } catch (error) {
      toastError(error);
    }
  };

  const clearProfileCache = async (profile: BrowserProfile, scope: ProfileClearCacheScope) => {
    const scopeLabel = scope === 'http'
      ? 'HTTP / GPU 缓存'
      : scope === 'site-data'
        ? '站点数据缓存（LocalStorage / IndexedDB / Service Worker）'
        : '全部缓存（保留 Cookie）';
    if (!window.confirm(`确定清空窗口「${profile.name}」的${scopeLabel}吗？`)) return;
    try {
      const result = await window.shadowedge.api['profile:clearCache']({ profileId: profile.id, scope });
      useStore.getState().toast(
        'info',
        result.clearedEntries > 0
          ? `已清空「${profile.name}」的${scopeLabel}（清理 ${result.clearedEntries} 处缓存目录）`
          : `已清空「${profile.name}」的${scopeLabel}`,
      );
    } catch (error) {
      toastError(error);
    }
  };

  const clearProfileCookies = async (profile: BrowserProfile) => {
    if (!window.confirm(`确定清除窗口「${profile.name}」的全部 Cookie 吗？这会退出已登录的网站会话。`)) return;
    try {
      const result = await window.shadowedge.api['profile:clearCookies'](profile.id);
      useStore.getState().toast('info', `已清除「${profile.name}」的 ${result.clearedCookies} 条 Cookie`);
    } catch (error) {
      toastError(error);
    }
  };

  const deleteActivePermanent = async (profile: BrowserProfile) => {
    if (!window.confirm(`确定彻底删除窗口「${profile.name}」吗？此操作会立即清除本地数据目录且不可恢复。`)) return;
    try {
      await window.shadowedge.api['profile:delete'](profile.id);
      await window.shadowedge.api['profile:deletePermanent'](profile.id);
      useStore.getState().toast('info', `已彻底删除窗口「${profile.name}」`);
      await Promise.all([refresh(), refreshTrash()]);
    } catch (error) {
      toastError(error);
    }
  };

  const close = async (profileId: string) => {
    try {
      await window.shadowedge.api['profile:close'](profileId);
      useStore.getState().toast('info', '环境已停止，登录态已加密保存');
    } catch (error) {
      toastError(error);
    }
  };

  const restart = async (profileId: string) => {
    // 不用会吞错的卡片启动/停止包装；只有两步都成功才允许提示“已重新选路”。
    await window.shadowedge.api['profile:close'](profileId);
    const result = await window.shadowedge.api['profile:launch']({ profileId });
    setKernels((current) => ({ ...current, [profileId]: result.kernelUsed }));
    if (result.kernelUsed === 'patchright-chromium') {
      useStore.getState().toast('warn', '自研内核不可用，本次已明确回退 Patchright');
    }
  };

  const switchSite = async (profileId: string, siteId: string) => {
    if (!siteId) return;
    try {
      const result = await window.shadowedge.api['profile:switchSite']({ profileId, siteId });
      setProfiles(profiles.map((profile) => profile.id === profileId ? result.profile : profile));
      useStore.getState().toast(
        result.failures.length > 0 ? 'warn' : 'info',
        result.opened ? '站点配置已保存，并已在当前环境打开' : '站点配置已保存，下次启动生效',
      );
    } catch (error) { toastError(error); }
  };

  const normalizedKeyword = keyword.trim().toLowerCase();
  const matchesFilters = (profile: BrowserProfile) =>
    (!groupFilter || profile.groupId === groupFilter) &&
    (!tagFilter || profile.tags.includes(tagFilter)) &&
    (!normalizedKeyword || profile.name.toLowerCase().includes(normalizedKeyword) ||
      (profile.platformTag ?? '').toLowerCase().includes(normalizedKeyword) ||
      profile.tags.some((tag) => tag.toLowerCase().includes(normalizedKeyword)));
  const filters: ProfileFilters = {
    keyword, groupId: groupFilter, tag: tagFilter, platformTag: platformTagFilter,
    favoritesOnly, recentOnly,
  };
  const visibleProfiles = sortProfiles(
    profiles.filter((profile) => matchesFilters(profile) &&
      matchesPlatformFilter(profile, platformTagFilter) &&
      (!favoritesOnly || profile.favorite) && (!recentOnly || hasRecentUse(profile))),
    sortMode,
  );
  const pagination = paginateProfiles(visibleProfiles, page, pageSize);
  const pageProfiles = pagination.items;
  const visibleTrashProfiles = trashProfiles.filter(matchesFilters);
  const favoriteCount = profiles.filter((profile) => profile.favorite).length;
  const recentCount = profiles.filter(hasRecentUse).length;
  const platformSummary = summarizePlatformFilters(profiles, policies, platformTagFilter);
  const availableTags = [...new Set([...profiles, ...trashProfiles].flatMap((profile) => profile.tags))]
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const selectedProfiles = visibleProfiles.filter((profile) => selectedIds.has(profile.id));
  const pageSelectedProfiles = pageProfiles.filter((profile) => selectedIds.has(profile.id));
  const allPageSelected = pageProfiles.length > 0 && pageSelectedProfiles.length === pageProfiles.length;
  const somePageSelected = pageSelectedProfiles.length > 0;
  const launchTargets = selectedProfiles.filter(
    (profile) => profile.status !== 'running' && profile.status !== 'launching',
  );
  const closeTargets = selectedProfiles.filter(
    (profile) => profile.status === 'running' || profile.status === 'launching',
  );
  const checkTargets = selectedProfiles.filter((profile) => profile.proxyId || profile.backupProxyId);

  const exportInventory = async () => {
    if (exportingInventory || visibleProfiles.length === 0) return;
    setExportingInventory(true);
    try {
      const result = await window.shadowedge.api['profile:exportInventory']({
        profileIds: visibleProfiles.map((profile) => profile.id),
      });
      if (result.saved) {
        useStore.getState().toast(
          'info',
          `已导出 ${result.exportedCount} 个环境的管理清单（CSV，不含登录态和代理凭据）`,
        );
      }
    } catch (error) {
      toastError(error);
    } finally {
      setExportingInventory(false);
    }
  };

  useEffect(() => {
    setPage((current) => current === pagination.page ? current : pagination.page);
  }, [pagination.page]);

  const recordChainResult = (result: ProfileProxyChainStatus) => {
    setChainResults((current) => ({ ...current, [result.profileId]: result }));
  };

  const saveOrder = async (next: BrowserProfile[]) => {
    if (orderSavingRef.current) return;
    orderSavingRef.current = true;
    setOrderSaving(true);
    setProfiles(next);
    try {
      const saved = await window.shadowedge.api['profile:reorder']({
        profileIds: next.map((profile) => profile.id),
      });
      setProfiles(saved);
      useStore.getState().toast('info', '环境顺序已保存');
    } catch (error) {
      toastError(error);
      try {
        await refresh();
      } catch (refreshError) {
        toastError(refreshError);
      }
    } finally {
      orderSavingRef.current = false;
      setOrderSaving(false);
    }
  };

  const moveByKeyboard = (event: KeyboardEvent<HTMLButtonElement>, profileId: string) => {
    const supportedKeys = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End'];
    if (!supportedKeys.includes(event.key)) return;
    event.preventDefault();
    if (sortMode !== 'manual' || orderSavingRef.current || batchBusy !== null) return;
    const all = useStore.getState().profiles;
    const visible = visibleProfiles;
    const index = visible.findIndex((profile) => profile.id === profileId);
    if (index < 0 || visible.length < 2) return;
    let targetId: string | undefined;
    let position: ProfileDropPosition = 'before';
    if (event.key === 'Home' && index > 0) {
      targetId = visible[0]?.id;
    } else if (event.key === 'End' && index < visible.length - 1) {
      targetId = visible[visible.length - 1]?.id;
      position = 'after';
    } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowUp') && index > 0) {
      targetId = visible[index - 1]?.id;
    } else if ((event.key === 'ArrowRight' || event.key === 'ArrowDown') && index < visible.length - 1) {
      targetId = visible[index + 1]?.id;
      position = 'after';
    }
    if (!targetId) return;
    const next = moveProfile(all, profileId, targetId, position);
    if (next !== all) void saveOrder(next);
  };

  const dragOver = (event: DragEvent<HTMLElement>, targetId: string) => {
    if (sortMode !== 'manual' || !draggedId || draggedId === targetId || orderSavingRef.current) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const bounds = event.currentTarget.getBoundingClientRect();
    const sameRow = event.clientY >= bounds.top && event.clientY <= bounds.bottom;
    const position: ProfileDropPosition = sameRow
      ? (event.clientX < bounds.left + bounds.width / 2 ? 'before' : 'after')
      : (event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after');
    if (dropTarget?.profileId !== targetId || dropTarget.position !== position) {
      setDropTarget({ profileId: targetId, position });
    }
  };

  const dropProfile = (event: DragEvent<HTMLElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = draggedId ?? event.dataTransfer.getData('application/x-shadowedge-profile');
    const position = dropTarget?.profileId === targetId ? dropTarget.position : 'before';
    setDraggedId(null);
    setDropTarget(null);
    if (sortMode !== 'manual' || !sourceId || sourceId === targetId || orderSavingRef.current) return;
    const all = useStore.getState().profiles;
    const next = moveProfile(all, sourceId, targetId, position);
    if (next !== all) void saveOrder(next);
  };

  const launchSelected = async () => {
    if (launchTargets.length === 0 || batchBusy) return;
    setBatchBusy('launch');
    try {
      const results = await window.shadowedge.api['profile:launchMany']({
        items: launchTargets.map((profile) => ({ profileId: profile.id })),
      });
      let fallbackCount = 0;
      for (const result of results) {
        if (!result.ok) continue;
        setKernels((current) => ({
          ...current,
          [result.value.profileId]: result.value.kernelUsed,
        }));
        if (result.value.kernelUsed === 'patchright-chromium') fallbackCount += 1;
      }
      const failed = results.length - results.filter((result) => result.ok).length;
      setBatchFeedback({
        title: '批量启动',
        successCount: results.length - failed,
        failures: batchFailures(results, launchTargets),
        note: fallbackCount > 0 ? `${fallbackCount} 个环境回退到 Patchright` : undefined,
      });
      useStore.getState().toast(
        failed > 0 || fallbackCount > 0 ? 'warn' : 'info',
        `批量启动：成功 ${results.length - failed} 个，失败 ${failed} 个` +
          `${fallbackCount > 0 ? `，${fallbackCount} 个回退 Patchright` : ''}`,
      );
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBatchBusy(null);
    }
  };

  const closeSelected = async () => {
    if (closeTargets.length === 0 || batchBusy) return;
    setBatchBusy('close');
    try {
      const results = await window.shadowedge.api['profile:closeMany']({
        profileIds: closeTargets.map((profile) => profile.id),
      });
      const failed = results.length - results.filter((result) => result.ok).length;
      setBatchFeedback({
        title: '批量停止',
        successCount: results.length - failed,
        failures: batchFailures(results, closeTargets),
      });
      useStore.getState().toast(
        failed > 0 ? 'warn' : 'info',
        `批量停止：成功 ${results.length - failed} 个，失败 ${failed} 个`,
      );
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBatchBusy(null);
    }
  };

  const checkSelected = async () => {
    if (checkTargets.length === 0 || batchBusy) return;
    setBatchBusy('check');
    setCheckingIds(new Set(checkTargets.map((profile) => profile.id)));
    try {
      const results = await window.shadowedge.api['profile:checkProxyChainMany']({
        profileIds: checkTargets.map((profile) => profile.id),
      });
      const checked: ProfileProxyChainStatus[] = [];
      for (const result of results) {
        if (!result.ok) continue;
        checked.push(result.value);
        recordChainResult(result.value);
      }
      const unhealthy = checked.filter((chain) =>
        [
          chain.primary,
          chain.backup,
          ...(chain.primaryUpstreams ?? (chain.primaryUpstream ? [chain.primaryUpstream] : [])),
          ...(chain.backupUpstreams ?? (chain.backupUpstream ? [chain.backupUpstream] : [])),
        ].some((health) => health?.reachable === false));
      const failures = batchFailures(results, checkTargets);
      const unhealthyNames = checked.flatMap((chain) => {
        if (!unhealthy.includes(chain)) return [];
        return [checkTargets.find((profile) => profile.id === chain.profileId)?.name ?? chain.profileId];
      });
      setBatchFeedback({
        title: '批量线路检测',
        successCount: checked.length,
        failures,
        heading: `批量线路检测：完成 ${checked.length} 个，线路异常 ${unhealthy.length} 个，检测失败 ${failures.length} 个`,
        warning: unhealthy.length > 0 || failures.length > 0,
        note: unhealthyNames.length > 0 ? `请查看：${unhealthyNames.slice(0, 5).join('、')}${unhealthyNames.length > 5 ? ' 等' : ''}` : undefined,
      });
      useStore.getState().toast(
        unhealthy.length > 0 || failures.length > 0 ? 'warn' : 'info',
        `批量线路检测完成：${checked.length} 个环境，${unhealthy.length} 个存在不可用线路`,
      );
    } catch (error) {
      toastError(error);
    } finally {
      setCheckingIds(new Set());
      setBatchBusy(null);
    }
  };

  const toggleSelected = (profileId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(profileId)) next.delete(profileId);
      else next.add(profileId);
      return next;
    });
  };

  const toggleCurrentPageSelected = () => {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const profile of pageProfiles) {
        if (allPageSelected) next.delete(profile.id);
        else next.add(profile.id);
      }
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelectedIds(new Set(visibleProfiles.map((profile) => profile.id)));
  };

  const proxyLabel = (proxyId?: string) => proxyId === LOCAL_BACKUP_PROXY_ID
    ? '本地代理' : proxies.find((p) => p.id === proxyId)?.label;

  const runningCount = profiles.filter((profile) => profile.status === 'running').length;
  const errorCount = profiles.filter((profile) => profile.status === 'error').length;
  const configuredCount = profiles.filter((profile) => profile.proxyId).length;
  const customProfileCount = profiles.filter((profile) => (profile.provisioningMode ?? 'custom') !== 'managed').length;
  const managedProfileCount = profiles.length - customProfileCount;

  return (
    <div className="content-container">
      <header className="page-header">
        <div>
          <div className="page-eyebrow">BROWSER ENVIRONMENTS</div>
          <h2 className="page-title">环境管理</h2>
          <p className="page-description">集中管理独立浏览器环境，确保每个数字身份安全、稳定地运行。</p>
        </div>
        <div className="page-actions">
          {view === 'active' && selectedProfiles.length === 1 && (
            <button type="button" className="button" onClick={() => setGovernanceTarget(selectedProfiles[0] ?? null)}>
              <Icon name="shield" size={15} />治理与授权
            </button>
          )}
          {view === 'active' && <button type="button" className="button" onClick={() => setBatchImporting(true)}><Icon name="upload" size={15} />批量导入店铺</button>}
          {view === 'active' && <button type="button" className="button" onClick={() => setWorkspaceBackup(true)}><Icon name="shield" size={15} />工作区备份</button>}
          {view === 'active' && <button type="button" className="button" onClick={() => setBackup({ mode: 'import' })}><Icon name="upload" size={15} />导入环境</button>}
          {view === 'active' && <button type="button" className="button primary" aria-label="+ 新建 / 批量创建" onClick={() => setCreating(true)}>
            <Icon name="plus" size={16} />新建 / 批量创建
          </button>}
        </div>
      </header>

      <section className="stats-grid" aria-label="环境概览">
        <div className="stat-card"><div className="stat-icon"><Icon name="layers" size={19} /></div><div><div className="stat-value">{profiles.length}</div><div className="stat-label">全部环境</div></div></div>
        <div className="stat-card"><div className="stat-icon green"><Icon name="activity" size={19} /></div><div><div className="stat-value">{runningCount}</div><div className="stat-label">正在运行</div></div></div>
        <div className="stat-card"><div className="stat-icon amber"><Icon name="globe" size={19} /></div><div><div className="stat-value">{configuredCount}</div><div className="stat-label">已配置代理</div></div></div>
        <div className="stat-card"><div className="stat-icon red"><Icon name="alert" size={19} /></div><div><div className="stat-value">{errorCount}</div><div className="stat-label">异常环境</div></div></div>
      </section>

      <div className="security-banner session-restore-banner">
        <Icon name="shield" size={16} />
        <span><strong>登录态自动保护</strong>重新打开环境会恢复 Cookie、站点数据和上次页面；停止环境或退出应用时会生成完整加密快照。</span>
      </div>

      <section className="profile-panel" aria-label="环境列表">
        <div className="profile-view-tabs" aria-label="环境视图">
          <button type="button" className={view === 'active' ? 'active' : ''} onClick={() => { setView('active'); setSelectedIds(new Set()); setPage(1); }}>正常环境</button>
          <button type="button" className={view === 'trash' ? 'active' : ''} onClick={() => { setView('trash'); setSelectedIds(new Set()); setPage(1); void refreshTrash(); }}>回收站 ({trashProfiles.length})</button>
          <span className="bit-quota-pill" style={{ marginLeft: 'auto' }} data-exhausted={customProfileCount >= FREE_CUSTOM_PROFILE_LIMIT}>
            托管 {managedProfileCount} · 自定义 {customProfileCount}/{FREE_CUSTOM_PROFILE_LIMIT}
          </span>
        </div>
        <div className="profile-toolbar">
          <div className="search-field"><Icon name="search" size={15} /><input className="input" aria-label="搜索环境" maxLength={200} placeholder="搜索名称、平台或标签…" value={keyword} onChange={(event) => { setKeyword(event.target.value); setPage(1); setSelectedIds(new Set()); }} /></div>
          <select className="select toolbar-select profile-group-filter" aria-label="按分组筛选" value={groupFilter} onChange={(event) => { setGroupFilter(event.target.value); setPage(1); setSelectedIds(new Set()); }}>
            <option value="">全部分组</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
          <select className="select toolbar-select profile-tag-filter" aria-label="按标签筛选" value={tagFilter} onChange={(event) => { setTagFilter(event.target.value); setPage(1); setSelectedIds(new Set()); }}>
            <option value="">全部标签</option>
            {availableTags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
          </select>
          {view === 'active' && <select className="select toolbar-select profile-sort-select" aria-label="环境排序" value={sortMode}
            onChange={(event) => changeSortMode(parseProfileSortMode(event.target.value))}>
            {PROFILE_SORT_MODES.map((value) => (
              <option key={value} value={value}>{PROFILE_SORT_LABELS[value]}</option>
            ))}
          </select>}
          {view === 'active' && groupFilter && <button type="button" className="button small danger" onClick={() => void deleteGroup()}>删除当前分组</button>}
          {view === 'active' && <div className="group-controls">
            <input className="input" aria-label="新分组名称" placeholder="新分组名称" value={newGroupName} onChange={(event) => setNewGroupName(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void createGroup(); }} />
            <button type="button" className="button small" disabled={!newGroupName.trim()} onClick={() => void createGroup()}><Icon name="plus" size={13} />创建分组</button>
          </div>}
        </div>

        {view === 'active' && profiles.length > 0 && (
          <ProfileViewBar
            filters={filters}
            sortMode={sortMode}
            columns={columns}
            pageSize={pageSize}
            views={savedViewsState.views}
            storageIssue={savedViewsState.issue}
            favoriteCount={favoriteCount}
            recentCount={recentCount}
            resultCount={visibleProfiles.length}
            exporting={exportingInventory}
            onExport={() => void exportInventory()}
            platformTag={platformTagFilter}
            platformOptions={platformSummary.options}
            unassignedPlatformCount={platformSummary.unassignedCount}
            onPlatformChange={(next) => {
              setPlatformTagFilter(next);
              setPage(1);
              setSelectedIds(new Set());
            }}
            onToggleFavorites={() => {
              setFavoritesOnly((current) => !current);
              setPage(1);
              setSelectedIds(new Set());
            }}
            onToggleRecent={() => {
              setRecentOnly((current) => !current);
              if (!recentOnly) changeSortMode('recent');
              setPage(1);
              setSelectedIds(new Set());
            }}
            onClearFilters={clearFilters}
            onSaveNew={() => setViewNameDialog({
              mode: 'create', filters: { ...filters }, sortMode, columns: { ...columns }, pageSize,
            })}
            onApply={applySavedView}
            onRename={(view) => setViewNameDialog({ mode: 'rename', viewId: view.id })}
            onDelete={(view) => deleteSavedView(view)}
          />
        )}

        {view === 'trash' ? (
          visibleTrashProfiles.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon"><Icon name={trashProfiles.length === 0 ? 'trash' : 'search'} size={24} /></div>
              <h3>{trashProfiles.length === 0 ? '回收站为空' : '没有符合条件的回收站环境'}</h3>
              <p>{trashProfiles.length === 0 ? '删除的环境会保留在这里，恢复前不会清理本地数据。' : '可以更换关键词、分组或标签后再试。'}</p>
            </div>
          ) : (
            <div className="recycle-list">
              {visibleTrashProfiles.map((profile) => (
                <article className="recycle-item" key={profile.id}>
                  <div><h3>{profile.name}</h3><p>移入时间：{profile.deletedAt ? new Date(profile.deletedAt).toLocaleString('zh-CN') : '未知'}</p></div>
                  <div className="profile-tags">{profile.tags.map((tag) => <span className="profile-tag" key={tag}>{tag}</span>)}</div>
                  <div className="recycle-actions"><button type="button" className="button small primary" onClick={() => void restore(profile)}>恢复环境</button><button type="button" className="button small danger" onClick={() => void deletePermanent(profile)}>永久删除</button></div>
                </article>
              ))}
            </div>
          )
        ) : profiles.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon"><Icon name="layers" size={25} /></div>
            <h3>从第一个安全环境开始</h3>
            <p>暂无环境。点击「新建 / 批量创建」创建第一个隔离环境。</p>
            <button type="button" className="button primary" onClick={() => setCreating(true)}><Icon name="plus" size={15} />开始创建</button>
          </div>
        ) : (
          <>
            {batchFeedback && (
              <div className={`batch-feedback${(batchFeedback.warning ?? (batchFeedback.failures.length > 0 || Boolean(batchFeedback.note))) ? ' warning' : ''}`} role="status" aria-live="polite">
                <div className="batch-feedback-heading">
                  <Icon name={(batchFeedback.warning ?? (batchFeedback.failures.length > 0 || Boolean(batchFeedback.note))) ? 'alert' : 'check'} size={17} />
                  <strong>{batchFeedback.heading ?? `${batchFeedback.title}：成功 ${batchFeedback.successCount} 个，失败 ${batchFeedback.failures.length} 个`}</strong>
                  <button type="button" aria-label="关闭批量操作结果" onClick={() => setBatchFeedback(null)}>关闭</button>
                </div>
                {batchFeedback.note && <p>{batchFeedback.note}</p>}
                {batchFeedback.failures.length > 0 && (
                  <ul>
                    {batchFeedback.failures.slice(0, 5).map((failure, index) => <li key={`${failure.name}-${index}`}><strong>{failure.name}</strong><span>{failure.message}</span></li>)}
                  </ul>
                )}
                {batchFeedback.failures.length > 5 && <p>另有 {batchFeedback.failures.length - 5} 个失败项，请缩小选择范围后重试。</p>}
              </div>
            )}
            <ProfileSelectionBar
              visibleCount={visibleProfiles.length}
              pageItemCount={pageProfiles.length}
              selectedCount={selectedProfiles.length}
              launchCount={launchTargets.length}
              closeCount={closeTargets.length}
              checkCount={checkTargets.length}
              allPageSelected={allPageSelected}
              somePageSelected={somePageSelected}
              orderSaving={orderSaving}
              sortMode={sortMode}
              layout={layout}
              batchBusy={batchBusy}
              onToggleCurrentPage={toggleCurrentPageSelected}
              onSelectAllVisible={selectAllVisible}
              onClearSelection={() => setSelectedIds(new Set())}
              onBatchEdit={() => setBatchEditing(true)}
              onCheckSelected={() => void checkSelected()}
              onLaunchSelected={() => void launchSelected()}
              onCloseSelected={() => void closeSelected()}
              onLayoutChange={changeLayout}
              onColumnSettings={() => setColumnSettingsOpen(true)}
            />

            {visibleProfiles.length === 0 ? (
              <div className="empty-state">
                <div className="empty-icon"><Icon name={recentOnly && recentCount === 0 ? 'clock' : favoritesOnly && favoriteCount === 0 ? 'star' : 'search'} size={23} /></div>
                <h3>{recentOnly && recentCount === 0
                  ? '还没有打开记录'
                  : favoritesOnly && favoriteCount === 0 ? '还没有星标环境' : '未找到匹配的环境'}</h3>
                <p>{recentOnly && recentCount === 0
                  ? '启动并使用过的环境会按最近打开时间集中显示在这里；新环境仍可在“全部”中找到。'
                  : favoritesOnly && favoriteCount === 0
                  ? '点击环境卡片或列表名称旁的星标，即可把常用环境集中到这里。'
                  : '没有符合当前搜索、平台、分组、标签、星标或最近打开条件的环境。'}</p>
                {(keyword || groupFilter || tagFilter || platformTagFilter !== '' || favoritesOnly || recentOnly) && (
                  <button type="button" className="button" onClick={clearFilters}>清除全部筛选</button>
                )}
              </div>
            ) : (
              <>
              {layout === 'table' ? (
                <ProfileTable
                  profiles={pageProfiles}
                  groups={groups}
                  proxies={proxies}
                  proxyHealth={proxyHealth}
                  proxyRoutes={proxyRoutes}
                  policies={policies}
                  columns={columns}
                  selectedIds={selectedIds}
                  disabled={batchBusy !== null}
                  pendingLaunches={pendingLaunches}
                  favoritePending={favoritePending}
                  onToggleSelected={toggleSelected}
                  onToggleFavorite={(profile) => void toggleFavorite(profile)}
                  onLaunch={launch}
                  onClose={close}
                  onEdit={(profile) => setEditing({ profile, focusFingerprint: false })}
                  onClone={setCloning}
                  onExportCookies={(profile) => void exportProfileCookies(profile)}
                  onShare={setGovernanceTarget}
                  onTransfer={setTransferring}
                  onClearCache={(profile, scope) => void clearProfileCache(profile, scope)}
                  onClearCookies={(profile) => void clearProfileCookies(profile)}
                  onViewFingerprint={setViewingFingerprint}
                  onUpgrade={setUpgrading}
                  onShowVersions={setStateVersions}
                  onShowDownloads={setDownloadsProfile}
                  onOpenNotifications={(profile) => void openNotificationSettings(profile.id)}
                  onBackup={(profile) => setBackup({ mode: 'export', profileId: profile.id })}
                  onDelete={(profile) => void remove(profile)}
                  onDeletePermanent={(profile) => void deleteActivePermanent(profile)}
                  onSwitchSite={switchSite}
                />
              ) : (
              <div className="profile-list">
                {pageProfiles.map((profile) => {
                  const selected = selectedIds.has(profile.id);
                  const route = proxyRoutes[profile.id];
                  const groupName = groups.find((group) => group.id === profile.groupId)?.name ?? '未分组';
                  const userTags = profile.tags.filter((tag) => tag.toLocaleLowerCase() !== profile.platformTag?.toLocaleLowerCase());
                  return (
                    <article
                      key={profile.id}
                      data-profile-id={profile.id}
                      className={`profile-card${selected ? ' selected' : ''}${draggedId === profile.id ? ' dragging' : ''}${dropTarget?.profileId === profile.id ? ` drop-${dropTarget.position}` : ''}`}
                      onDragOver={(event) => dragOver(event, profile.id)}
                      onDrop={(event) => dropProfile(event, profile.id)}
                    >
                      <div className="profile-card-header">
                        <button
                          type="button"
                          className="profile-drag-handle"
                          aria-label={`调整顺序 ${profile.name}`}
                          title={sortMode === 'manual' ? '拖动排序；也可用方向键、Home、End 调整' : '当前为视图排序；切回手动排序后可调整显示顺序'}
                          draggable={sortMode === 'manual' && !orderSaving && batchBusy === null && pageProfiles.length > 1}
                          aria-disabled={sortMode !== 'manual' || orderSaving || batchBusy !== null || pageProfiles.length < 2}
                          disabled={sortMode !== 'manual' || batchBusy !== null || pageProfiles.length < 2}
                          onKeyDown={(event) => moveByKeyboard(event, profile.id)}
                          onDragStart={(event) => {
                            setDraggedId(profile.id);
                            setDropTarget(null);
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('application/x-shadowedge-profile', profile.id);
                            event.dataTransfer.setData('text/plain', profile.id);
                          }}
                          onDragEnd={() => { setDraggedId(null); setDropTarget(null); }}
                        ><Icon name="grip" size={15} /></button>
                        <label className="profile-select"><input aria-label={`选择环境 ${profile.name}`} type="checkbox" checked={selected} onChange={() => toggleSelected(profile.id)} /></label>
                        <ProfileInstanceIcon name={profile.name} appearance={profile.appearance} compact />
                        <div className="profile-identity">
                          <h3 className="profile-name" title={profile.name}>{profile.name}</h3>
                          <div className="profile-subtitle"><Icon name="folder" size={11} /><span>{groupName}</span></div>
                        </div>
                        <button type="button" className="icon-button profile-favorite-button"
                          aria-label={`${profile.favorite ? '取消星标' : '星标环境'} ${profile.name}`}
                          aria-pressed={Boolean(profile.favorite)} title={profile.favorite ? '取消星标' : '星标常用环境'}
                          disabled={batchBusy !== null || profile.status === 'launching' || pendingLaunches.has(profile.id) || favoritePending.has(profile.id)}
                          onClick={() => void toggleFavorite(profile)}>
                          <Icon name="star" size={14} />
                        </button>
                        <span className="status-badge" data-status={profile.status}>● {STATUS_LABEL[profile.status] ?? profile.status}</span>
                      </div>

                      <div className="profile-tags">
                        {profile.provisioningMode === 'managed' ? (
                          <span className="profile-tag managed">托管设备 · {profile.managedDevice?.region ?? '独享IP'}</span>
                        ) : (
                          <span className="profile-tag">自定义</span>
                        )}
                        <span className="profile-tag accent">{profile.platformTag ?? '通用环境'}</span>
                        <span className="profile-tag"><Icon name="globe" size={10} />{proxyLabel(profile.proxyId) ?? '直连'}</span>
                        {profile.backupProxyId && <span className="profile-tag">备用：{proxyLabel(profile.backupProxyId)}</span>}
                        {userTags.slice(0, 4).map((tag) => (
                          <span className="profile-tag user-tag" key={tag} title={tag}>
                            <span className="profile-tag-text">{tag}</span>
                          </span>
                        ))}
                        {userTags.length > 4 && (
                          <span className="profile-tag user-tag" title={`更多标签：${userTags.slice(4).join('、')}`}
                            aria-label={`还有 ${userTags.length - 4} 个标签：${userTags.slice(4).join('、')}`}>+{userTags.length - 4}</span>
                        )}
                      </div>
                      <div className="profile-network">
                        <ProxyChainPanel profile={profile} proxies={proxies} health={proxyHealth} route={route}
                          chainResult={chainResults[profile.id]} checking={checkingIds.has(profile.id)}
                          onChecked={recordChainResult} onRestart={() => restart(profile.id)} />
                      </div>
                      <div className="fingerprint-line" title={profile.fingerprint.userAgent}>
                        <Icon name="shield" size={11} />
                        <span>{profile.fingerprint.platform} · {profile.fingerprint.timezone} · 指纹已隔离</span>
                        <button type="button" className="fingerprint-settings-link" aria-label={`调整指纹 ${profile.name}`}
                          title="修改时区、语言和地理位置" onClick={() => setEditing({ profile, focusFingerprint: true })}>调整指纹</button>
                      </div>
                      <details className="profile-runtime-details">
                        <summary>内核与运行详情</summary>
                        <div className="profile-runtime-content">
                          <span className="profile-tag">固定内核：{profile.kernelVersion ?? '开发路径'}</span>
                          {profile.kernelUpgradeSourceId && <span className="profile-tag">灰度克隆</span>}
                          {kernels[profile.id] && <span className="profile-tag">实际驱动：{kernels[profile.id]}</span>}
                          <span className="profile-tag" title={profile.fingerprint.userAgent}>User-Agent：{profile.fingerprint.userAgent}</span>
                        </div>
                      </details>

                      {profile.platformTag && policies.some((policy) => policy.tag === profile.platformTag) && (
                        <select className="profile-site-select" aria-label={`切换站点 ${profile.name}`}
                          value={profile.platformSiteId ?? policies.find((policy) => policy.tag === profile.platformTag)?.sites.find((item) => profile.startupUrls.includes(item.url))?.id ?? ''}
                          disabled={batchBusy !== null || profile.status === 'launching'} onChange={(event) => void switchSite(profile.id, event.target.value)}>
                          <option value="">一键切换站点…</option>
                          {policies.find((policy) => policy.tag === profile.platformTag)?.sites.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                        </select>
                      )}

                      <div className="profile-card-actions">
                        {profile.status === 'running' || profile.status === 'launching' ? (
                          <button type="button" className="button small launch" aria-label="停止" disabled={batchBusy !== null} onClick={() => void close(profile.id)}><Icon name="square" size={11} />停止</button>
                        ) : (
                          <button type="button" className="button small launch" aria-label={pendingLaunches.has(profile.id) ? '检查链路中' : '启动'}
                            disabled={batchBusy !== null || pendingLaunches.has(profile.id)} onClick={() => void launch(profile.id)}>
                            <Icon name="play" size={12} />{pendingLaunches.has(profile.id) ? '检查链路中…' : '启动'}
                          </button>
                        )}
                        <div className="card-more">
                          <button type="button" className="icon-button" aria-label="编辑" title="修改窗口配置" disabled={batchBusy !== null || pendingLaunches.has(profile.id)} onClick={() => setEditing({ profile, focusFingerprint: false })}><Icon name="pencil" size={14} /></button>
                          <ProfileActionMenu
                            profile={profile}
                            disabled={batchBusy !== null}
                            launchPending={pendingLaunches.has(profile.id)}
                            onEdit={(item) => setEditing({ profile: item, focusFingerprint: false })}
                            onClone={setCloning}
                            onExportProfile={(item) => setBackup({ mode: 'export', profileId: item.id })}
                            onExportCookies={(item) => void exportProfileCookies(item)}
                            onShare={setGovernanceTarget}
                            onTransfer={setTransferring}
                            onClearCache={(item, scope) => void clearProfileCache(item, scope)}
                            onClearCookies={(item) => void clearProfileCookies(item)}
                            onDelete={(item) => void remove(item)}
                            onDeletePermanent={(item) => void deleteActivePermanent(item)}
                            onViewFingerprint={setViewingFingerprint}
                            onShowVersions={setStateVersions}
                            onShowDownloads={setDownloadsProfile}
                            onUpgrade={setUpgrading}
                            onOpenNotifications={(item) => void openNotificationSettings(item.id)}
                          />
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
              )}
              <ProfilePagination
                total={pagination.total}
                page={pagination.page}
                pageCount={pagination.pageCount}
                start={pagination.start}
                end={pagination.end}
                pageSize={pageSize}
                onPageChange={setPage}
                onPageSizeChange={changePageSize}
              />
              </>
            )}
          </>
        )}
      </section>

      {creating && <CreateProfileDialog onClose={() => setCreating(false)} onCreated={() => { setCreating(false); void refresh(); }} />}
      <BatchImportStoresDialog
        open={batchImporting}
        onClose={() => setBatchImporting(false)}
        onImported={(count) => {
          useStore.getState().toast('info', `已批量导入 ${count} 家店铺`);
          void refresh();
        }}
      />
      {governanceTarget && (
        <StoreGovernanceDialog
          profileId={governanceTarget.id}
          profileName={governanceTarget.name}
          onClose={() => setGovernanceTarget(null)}
        />
      )}
      {columnSettingsOpen && (
        <ProfileColumnSettingsDialog
          columns={columns}
          onClose={() => setColumnSettingsOpen(false)}
          onApply={(next) => { changeColumns(next); setColumnSettingsOpen(false); }}
        />
      )}
      {viewNameDialog && (
        <ProfileViewNameDialog
          views={savedViewsState.views}
          renameViewId={viewNameDialog.mode === 'rename' ? viewNameDialog.viewId : undefined}
          initialName={viewNameDialog.mode === 'rename'
            ? savedViewsState.views.find((view) => view.id === viewNameDialog.viewId)?.name ?? ''
            : ''}
          onClose={() => setViewNameDialog(null)}
          onSubmit={submitViewName}
        />
      )}
      {editing && <EditProfileDialog profile={editing.profile} focusFingerprint={editing.focusFingerprint} onClose={() => setEditing(null)} onSaved={() => void refresh()} />}
      {cloning && <CloneProfileDialog profile={cloning} onClose={() => setCloning(null)} onCloned={() => void refresh()} />}
      {transferring && <TransferProfileDialog profile={transferring} onClose={() => setTransferring(null)} onTransferred={() => void refresh()} />}
      {viewingFingerprint && (
        <FingerprintProfileDialog
          profile={viewingFingerprint}
          onClose={() => setViewingFingerprint(null)}
          onRotated={(updated) => {
            setViewingFingerprint(updated);
            setProfiles(useStore.getState().profiles.map((candidate) =>
              candidate.id === updated.id ? updated : candidate));
          }}
        />
      )}
      {batchEditing && <BatchEditDialog profiles={selectedProfiles} groups={groups} policies={policies} onClose={() => setBatchEditing(false)} onSaved={(results, details) => {
        const targets = selectedProfiles;
        const failures = batchFailures(results, targets);
        const successCount = results.length - failures.length;
        const nextLaunchChanged = details.proxyChanged || details.startupChanged || details.platformChanged;
        const hasRunningSuccess = nextLaunchChanged && results.some((result, index) => result.ok &&
          (targets[index]?.status === 'running' || targets[index]?.status === 'launching'));
        const changedLabels = [
          details.proxyChanged ? '线路' : '',
          details.startupChanged ? '启动页' : '',
          details.platformChanged ? '平台/站点策略' : '',
        ].filter(Boolean);
        const changedLabelText = changedLabels.length > 1
          ? `${changedLabels.slice(0, -1).join('、')}和${changedLabels.at(-1)}`
          : changedLabels[0] ?? '';
        const note = nextLaunchChanged && successCount > 0
          ? hasRunningSuccess
            ? `成功保存的${changedLabelText}配置将在对应环境下次启动后生效；运行中的环境未被自动停止或重启。`
            : `成功保存的${changedLabelText}配置将在对应环境下次启动后生效。`
          : undefined;
        setBatchFeedback({ title: '批量编辑', successCount, failures, note, warning: failures.length > 0 });
        setSelectedIds(new Set());
        useStore.getState().toast(failures.length > 0 ? 'warn' : 'info', `批量编辑：成功 ${successCount} 个，失败 ${failures.length} 个`);
        void refresh();
      }} />}
      {upgrading && <KernelUpgradeDialog source={upgrading} onClose={() => setUpgrading(null)} onChanged={() => void refresh()} />}
      {backup && <ProfileBackupDialog mode={backup.mode} profileId={backup.profileId} onClose={() => setBackup(null)} onImported={() => void refresh()} />}
      {workspaceBackup && <WorkspaceBackupDialog onClose={() => setWorkspaceBackup(false)} onRestored={() => void refreshWorkspace()} />}
      {stateVersions && <LoginStateVersionsDialog profile={stateVersions} onClose={() => setStateVersions(null)} />}
      {downloadsProfile && <ProfileDownloadsDialog profile={downloadsProfile} onClose={() => setDownloadsProfile(null)} />}
    </div>
  );
}
