import { useEffect, useRef } from 'react';
import { Icon } from './Icon.js';
import { PROFILE_SORT_LABELS, type ProfileSortMode } from '../pages/profile-view-preferences.js';

type ProfileLayout = 'cards' | 'table';
type BatchBusy = 'launch' | 'close' | 'check' | null;

interface Props {
  visibleCount: number;
  pageItemCount: number;
  selectedCount: number;
  launchCount: number;
  closeCount: number;
  checkCount: number;
  allPageSelected: boolean;
  somePageSelected: boolean;
  orderSaving: boolean;
  sortMode: ProfileSortMode;
  layout: ProfileLayout;
  batchBusy: BatchBusy;
  onToggleCurrentPage: () => void;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  onBatchEdit: () => void;
  onCheckSelected: () => void;
  onLaunchSelected: () => void;
  onCloseSelected: () => void;
  onLayoutChange: (layout: ProfileLayout) => void;
  onColumnSettings: () => void;
}

export function ProfileSelectionBar({
  visibleCount, pageItemCount, selectedCount, launchCount, closeCount, checkCount,
  allPageSelected, somePageSelected, orderSaving, sortMode, layout, batchBusy,
  onToggleCurrentPage, onSelectAllVisible, onClearSelection, onBatchEdit,
  onCheckSelected, onLaunchSelected, onCloseSelected, onLayoutChange, onColumnSettings,
}: Props) {
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected && !allPageSelected;
    }
  }, [somePageSelected, allPageSelected]);

  return (
    <div className="selection-bar">
      <label className="check-label">
        <input ref={selectAllRef} aria-label="全选环境" title="仅选择当前页，其他页已选环境会保留"
          type="checkbox" checked={allPageSelected} onChange={onToggleCurrentPage} />
        全选本页
      </label>
      <span className="selection-count" aria-live="polite">已选 {selectedCount} 项</span>
      {selectedCount > 0 && (
        <button type="button" className="selection-text-button" onClick={onClearSelection}>清除选择</button>
      )}
      {allPageSelected && visibleCount > pageItemCount && selectedCount < visibleCount && (
        <button type="button" className="selection-text-button selection-all-results"
          onClick={onSelectAllVisible}>选择全部 {visibleCount} 个筛选结果</button>
      )}
      <div className="selection-actions">
        <button type="button" className="button small" disabled={selectedCount === 0 || batchBusy !== null}
          onClick={onBatchEdit}>
          <Icon name="pencil" size={12} />{`批量编辑${selectedCount > 0 ? ` (${selectedCount})` : ''}`}
        </button>
        <button type="button" className="button small" disabled={checkCount === 0 || batchBusy !== null}
          title={checkCount === 0 ? '请选择已配置代理的环境' : '分别检测主备线路及其前置节点'}
          onClick={onCheckSelected}>
          <Icon name="activity" size={12} />{batchBusy === 'check' ? '批量检测中…' : `批量检测${checkCount > 0 ? ` (${checkCount})` : ''}`}
        </button>
        <button type="button" className="button small success" disabled={launchCount === 0 || batchBusy !== null}
          onClick={onLaunchSelected}>
          <Icon name="play" size={12} />{batchBusy === 'launch' ? '批量启动中…' : `批量启动${launchCount > 0 ? ` (${launchCount})` : ''}`}
        </button>
        <button type="button" className="button small danger" disabled={closeCount === 0 || batchBusy !== null}
          onClick={onCloseSelected}>
          <Icon name="square" size={11} />{batchBusy === 'close' ? '批量停止中…' : `批量停止${closeCount > 0 ? ` (${closeCount})` : ''}`}
        </button>
      </div>
      <div className="selection-view-controls">
        {selectedCount === 0 && <span className="results-count">{orderSaving ? '正在保存顺序…' : sortMode !== 'manual' ? `${visibleCount} 个环境 · ${PROFILE_SORT_LABELS[sortMode]}，手动顺序未改变` : layout === 'table' ? `${visibleCount} 个环境 · 回卡片可拖动排序` : `${visibleCount} 个环境 · 可拖动排序`}</span>}
        {layout === 'table' && (
          <button type="button" className="button small profile-columns-trigger" onClick={onColumnSettings}>
            <Icon name="settings" size={12} />列设置
          </button>
        )}
        <div className="layout-switch" role="group" aria-label="环境列表显示方式">
          <button type="button" aria-pressed={layout === 'cards'} className={layout === 'cards' ? 'active' : ''}
            onClick={() => onLayoutChange('cards')}><Icon name="layers" size={12} />卡片</button>
          <button type="button" aria-pressed={layout === 'table'} className={layout === 'table' ? 'active' : ''}
            onClick={() => onLayoutChange('table')}><Icon name="table" size={12} />列表</button>
        </div>
      </div>
    </div>
  );
}
