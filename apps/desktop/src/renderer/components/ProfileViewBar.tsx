import { Icon } from './Icon.js';
import {
  hasProfileFilters,
  hasSavableProfileView,
  matchesSavedProfileView,
  MAX_SAVED_PROFILE_VIEWS,
  type ProfileFilters,
  type SavedProfileView,
  type SavedViewsStorageIssue,
} from '../pages/profile-filter-views.js';
import type { ProfileSortMode } from '../pages/profile-view-preferences.js';
import type { ProfileColumnPreferences } from '../pages/profile-table-preferences.js';
import type { ProfilePageSize } from '../pages/profile-pagination.js';
import {
  parsePlatformFilterOptionValue, platformFilterOptionValue,
  type PlatformFilterOption,
} from '../pages/profile-platform-filters.js';

interface Props {
  filters: ProfileFilters;
  sortMode: ProfileSortMode;
  columns: ProfileColumnPreferences;
  pageSize: ProfilePageSize;
  views: SavedProfileView[];
  storageIssue: SavedViewsStorageIssue;
  favoriteCount: number;
  recentCount: number;
  resultCount: number;
  exporting: boolean;
  onExport: () => void;
  platformTag: string | null;
  platformOptions: PlatformFilterOption[];
  unassignedPlatformCount: number;
  onPlatformChange: (platformTag: string | null) => void;
  onToggleFavorites: () => void;
  onToggleRecent: () => void;
  onClearFilters: () => void;
  onSaveNew: () => void;
  onApply: (view: SavedProfileView) => void;
  onRename: (view: SavedProfileView) => void;
  onDelete: (view: SavedProfileView) => void;
}

export function ProfileViewBar({
  filters, sortMode, columns, pageSize, views, storageIssue, favoriteCount, recentCount,
  resultCount, exporting, onExport, platformTag, platformOptions, unassignedPlatformCount, onPlatformChange,
  onToggleFavorites, onToggleRecent, onClearFilters, onSaveNew, onApply, onRename, onDelete,
}: Props) {
  const activeView = views.find((view) => matchesSavedProfileView(view, filters, sortMode, columns, pageSize));
  const filtering = hasProfileFilters(filters);
  const savable = hasSavableProfileView(filters, sortMode, columns, pageSize);
  const atLimit = views.length >= MAX_SAVED_PROFILE_VIEWS;
  const saveDisabled = !savable || activeView !== undefined || atLimit;
  const saveTitle = atLimit
    ? `最多保存 ${MAX_SAVED_PROFILE_VIEWS} 个视图，请先删除不再使用的视图`
    : activeView ? '当前筛选、排序和显示列已保存为视图'
      : !savable ? '先设置筛选条件、非手动排序或非默认显示列' : '将当前筛选、排序、显示列和每页数量保存为常用视图';

  return (
    <div className="profile-view-bar" aria-label="常用环境视图">
      <div className="profile-view-presets" role="group" aria-label="内置筛选">
        <button type="button" className={!filtering ? 'active' : ''} aria-pressed={!filtering} onClick={onClearFilters}>全部</button>
        <button type="button" className={filters.favoritesOnly ? 'active favorite-preset' : 'favorite-preset'}
          aria-pressed={filters.favoritesOnly} onClick={onToggleFavorites}>
          <Icon name="star" size={12} />星标 <span>{favoriteCount}</span>
        </button>
        <button type="button" className={filters.recentOnly ? 'active recent-preset' : 'recent-preset'}
          aria-pressed={filters.recentOnly} onClick={onToggleRecent}>
          <Icon name="clock" size={12} />最近打开 <span>{recentCount}</span>
        </button>
      </div>
      <label className="profile-platform-view" title="按业务平台筛选，可随常用视图保存">
        <Icon name="layers" size={12} />
        <span className="sr-only">平台视图</span>
        <select aria-label="平台视图" value={platformFilterOptionValue(platformTag)}
          onChange={(event) => onPlatformChange(parsePlatformFilterOptionValue(event.target.value))}>
          <option value={platformFilterOptionValue('')}>全部平台</option>
          <option value={platformFilterOptionValue(null)}>未设置平台 ({unassignedPlatformCount})</option>
          {platformOptions.map((option) => (
            <option key={option.key} value={platformFilterOptionValue(option.key)}>
              {option.label} ({option.count})
            </option>
          ))}
        </select>
      </label>
      <span className="profile-view-divider" aria-hidden="true" />
      <div className="saved-view-chips" aria-label="已保存的筛选视图">
        {views.length === 0 && <span className="saved-view-empty">暂无常用视图</span>}
        {views.map((view) => {
          const active = activeView?.id === view.id;
          return (
            <span className={`saved-view-chip${active ? ' active' : ''}`} key={view.id}>
              <button type="button" className="saved-view-apply" aria-pressed={active}
                title={`应用「${view.name}」`} onClick={() => onApply(view)}>{view.name}</button>
              {active && (
                <span className="saved-view-manage">
                  <button type="button" aria-label={`重命名视图 ${view.name}`} title="重命名视图" onClick={() => onRename(view)}>
                    <Icon name="pencil" size={11} />
                  </button>
                  <button type="button" className="danger" aria-label={`删除视图 ${view.name}`} title="删除视图" onClick={() => onDelete(view)}>
                    <Icon name="trash" size={11} />
                  </button>
                </span>
              )}
            </span>
          );
        })}
      </div>
      <div className="profile-view-actions">
        <button type="button" className="button small profile-view-export"
          disabled={resultCount === 0 || exporting}
          aria-label={`导出当前筛选的 ${resultCount} 个环境`}
          title={resultCount === 0 ? '当前没有可导出的环境' : `导出当前筛选后的全部 ${resultCount} 个环境；CSV 不含密码、Cookie、代理凭据或指纹详情`}
          onClick={onExport}>
          <Icon name="download" size={12} />{exporting ? '导出中…' : '导出结果'}
        </button>
        {filtering && <button type="button" className="profile-view-clear" onClick={onClearFilters}>清除筛选</button>}
        <button type="button" className="button small profile-view-save" disabled={saveDisabled} title={saveTitle} onClick={onSaveNew}>
          <Icon name="plus" size={12} />{atLimit ? '视图已满' : '保存视图'}
        </button>
      </div>
      {storageIssue && (
        <span className="profile-view-storage-warning" role="status">
          {storageIssue === 'unavailable'
            ? '本地存储不可用：常用视图仅保留在本次会话，刷新后会丢失。'
            : `本地视图数据部分损坏或超过 ${MAX_SAVED_PROFILE_VIEWS} 个，已忽略无效内容；再次保存会修复。`}
        </span>
      )}
    </div>
  );
}
