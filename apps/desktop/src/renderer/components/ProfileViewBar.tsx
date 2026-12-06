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

interface Props {
  filters: ProfileFilters;
  sortMode: ProfileSortMode;
  columns: ProfileColumnPreferences;
  views: SavedProfileView[];
  storageIssue: SavedViewsStorageIssue;
  favoriteCount: number;
  recentCount: number;
  onToggleFavorites: () => void;
  onToggleRecent: () => void;
  onClearFilters: () => void;
  onSaveNew: () => void;
  onApply: (view: SavedProfileView) => void;
  onRename: (view: SavedProfileView) => void;
  onDelete: (view: SavedProfileView) => void;
}

export function ProfileViewBar({
  filters, sortMode, columns, views, storageIssue, favoriteCount, recentCount,
  onToggleFavorites, onToggleRecent, onClearFilters, onSaveNew, onApply, onRename, onDelete,
}: Props) {
  const activeView = views.find((view) => matchesSavedProfileView(view, filters, sortMode, columns));
  const filtering = hasProfileFilters(filters);
  const savable = hasSavableProfileView(filters, sortMode, columns);
  const atLimit = views.length >= MAX_SAVED_PROFILE_VIEWS;
  const saveDisabled = !savable || activeView !== undefined || atLimit;
  const saveTitle = atLimit
    ? `最多保存 ${MAX_SAVED_PROFILE_VIEWS} 个视图，请先删除不再使用的视图`
    : activeView ? '当前筛选、排序和显示列已保存为视图'
      : !savable ? '先设置筛选条件、非手动排序或非默认显示列' : '将当前筛选、排序和显示列保存为常用视图';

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
