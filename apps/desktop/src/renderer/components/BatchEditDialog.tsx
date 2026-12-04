import { useState } from 'react';
import type {
  BrowserProfile, ErrorPayload, ProfileBatchUpdateInput, ProfileGroup, Result,
} from '@shadowedge/core';
import { toastError } from '../store.js';
import { useDialogFocus } from './useDialogFocus.js';

interface Props {
  profiles: BrowserProfile[];
  groups: ProfileGroup[];
  onClose: () => void;
  onSaved: (results: Array<Result<BrowserProfile, ErrorPayload>>) => void;
}

function parseTags(value: string): string[] {
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}

export function BatchEditDialog({ profiles, groups, onClose, onSaved }: Props) {
  const [groupSelection, setGroupSelection] = useState('keep');
  const [addTags, setAddTags] = useState('');
  const [removeTags, setRemoveTags] = useState('');
  const [busy, setBusy] = useState(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);
  const hasChanges = groupSelection !== 'keep' || Boolean(addTags.trim()) || Boolean(removeTags.trim());

  const submit = async () => {
    if (!hasChanges || busy) return;
    setBusy(true);
    try {
      const input: ProfileBatchUpdateInput = {
        profileIds: profiles.map((profile) => profile.id),
        ...(groupSelection === 'keep' ? {} : { groupId: groupSelection === 'clear' ? null : groupSelection }),
        addTags: parseTags(addTags),
        removeTags: parseTags(removeTags),
      };
      const results = await window.shadowedge.api['profile:updateMany'](input);
      onSaved(results);
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop batch-dialog-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <form ref={dialogRef} className="dialog-panel batch-edit-dialog" role="dialog" aria-modal="true" aria-label="批量编辑环境"
        onSubmit={(event) => { event.preventDefault(); void submit(); }} onClick={(event) => event.stopPropagation()}>
        <h3>批量编辑环境</h3>
        <p className="batch-edit-intro">已选择 {profiles.length} 个环境。未修改的项目保持原样，核心指纹与登录态不会变化。</p>
        <div className="batch-edit-profiles" aria-label="所选环境">
          {profiles.slice(0, 6).map((profile) => <span key={profile.id}>{profile.name}</span>)}
          {profiles.length > 6 && <span>另有 {profiles.length - 6} 个</span>}
        </div>

        <label className="batch-edit-field">环境分组
          <select aria-label="批量修改分组" value={groupSelection} onChange={(event) => setGroupSelection(event.target.value)}>
            <option value="keep">保持不变</option>
            <option value="clear">移出分组（设为未分组）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>移动到：{group.name}</option>)}
          </select>
        </label>
        <label className="batch-edit-field">添加标签（可选，逗号分隔）
          <input aria-label="批量添加标签" value={addTags} onChange={(event) => setAddTags(event.target.value)} placeholder="重点, 美区" />
        </label>
        <label className="batch-edit-field">移除标签（可选，逗号分隔）
          <input aria-label="批量移除标签" value={removeTags} onChange={(event) => setRemoveTags(event.target.value)} placeholder="旧标签, 待整理" />
        </label>
        <p className="batch-edit-hint">标签不区分大小写；同一标签同时添加和移除时，以移除为准。每个环境最多 20 个标签。</p>
        <div className="dialog-actions batch-edit-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={busy || !hasChanges}>
            {busy ? '正在应用…' : `应用到 ${profiles.length} 个环境`}
          </button>
        </div>
      </form>
    </div>
  );
}
