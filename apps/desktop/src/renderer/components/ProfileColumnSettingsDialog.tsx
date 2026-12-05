import { useState } from 'react';
import { useDialogFocus } from './useDialogFocus.js';
import {
  PROFILE_COLUMN_LABELS,
  PROFILE_OPTIONAL_COLUMNS,
  defaultProfileColumns,
  type ProfileColumnPreferences,
} from '../pages/profile-table-preferences.js';

interface Props {
  columns: ProfileColumnPreferences;
  onClose: () => void;
  onApply: (columns: ProfileColumnPreferences) => void;
}

export function ProfileColumnSettingsDialog({ columns, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<ProfileColumnPreferences>({ ...columns });
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose);

  return (
    <div className="dialog-backdrop profile-column-backdrop" onClick={onClose}>
      <form ref={dialogRef} className="dialog-panel profile-column-dialog" role="dialog" aria-modal="true"
        aria-label="列表列设置" onSubmit={(event) => { event.preventDefault(); onApply(draft); }}
        onClick={(event) => event.stopPropagation()}>
        <h3>列表列设置</h3>
        <p className="profile-column-intro">选择环境列表中显示的信息。选择、环境和操作列始终保留。</p>
        <fieldset className="profile-column-options">
          <legend className="sr-only">可选列</legend>
          {PROFILE_OPTIONAL_COLUMNS.map((column, index) => (
            <label key={column} className="check-setting">
              <input type="checkbox" data-dialog-initial-focus={index === 0 ? true : undefined}
                checked={draft[column]} onChange={(event) => setDraft((current) => ({
                  ...current, [column]: event.target.checked,
                }))} />
              <span><strong>{PROFILE_COLUMN_LABELS[column]}</strong></span>
            </label>
          ))}
        </fieldset>
        <p className="profile-column-hint">列设置会保存在本机，并随常用筛选视图一起应用；不会影响环境数据。</p>
        <div className="dialog-actions profile-column-actions">
          <button type="button" className="profile-column-reset" onClick={() => setDraft(defaultProfileColumns())}>恢复默认</button>
          <button type="button" onClick={onClose}>取消</button>
          <button type="submit" className="primary">保存设置</button>
        </div>
      </form>
    </div>
  );
}
