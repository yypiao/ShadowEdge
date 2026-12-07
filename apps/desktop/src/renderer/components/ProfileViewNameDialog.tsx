import { useState } from 'react';
import { useDialogFocus } from './useDialogFocus.js';
import {
  validateProfileViewName,
  type SavedProfileView,
} from '../pages/profile-filter-views.js';

interface Props {
  views: SavedProfileView[];
  initialName?: string;
  renameViewId?: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}

export function ProfileViewNameDialog({ views, initialName = '', renameViewId, onClose, onSubmit }: Props) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, submitted);
  const renaming = renameViewId !== undefined;

  const submit = () => {
    if (submitted) return;
    const validationError = validateProfileViewName(name, views, renameViewId);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSubmitted(true);
    onSubmit(name.trim());
  };

  return (
    <div className="dialog-backdrop profile-view-backdrop" onClick={() => { if (!submitted) onClose(); }}>
      <form ref={dialogRef} className="dialog-panel profile-view-name-dialog" role="dialog" aria-modal="true"
        aria-label={renaming ? '重命名常用视图' : '保存常用筛选视图'}
        onSubmit={(event) => { event.preventDefault(); submit(); }} onClick={(event) => event.stopPropagation()}>
        <h3>{renaming ? '重命名常用视图' : '保存常用筛选视图'}</h3>
        <p className="profile-view-dialog-intro">视图会保存当前关键词、平台、分组、标签、星标／最近打开条件、排序方式、列表显示列和每页数量。</p>
        <label className="profile-view-name-field">视图名称
          <input data-dialog-initial-focus autoFocus value={name} maxLength={30} placeholder="例如：美区重点店铺"
            onChange={(event) => { setName(event.target.value); setError(null); }}
            onFocus={(event) => event.currentTarget.select()} />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <p className="profile-view-dialog-hint">常用视图仅保存在这台电脑的当前应用中，不会同步到其他设备。</p>
        <div className="dialog-actions">
          <button type="button" disabled={submitted} onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={submitted}>
            {submitted ? '正在保存…' : renaming ? '保存名称' : '保存视图'}
          </button>
        </div>
      </form>
    </div>
  );
}
