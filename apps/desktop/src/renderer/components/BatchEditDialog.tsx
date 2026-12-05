import { useState } from 'react';
import type {
  BrowserProfile, ErrorPayload, ProfileBatchUpdateInput, ProfileGroup, Result,
} from '@shadowedge/core';
import { DIRECT_PROXY_ID } from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { useDialogFocus } from './useDialogFocus.js';
import { ProxySelect } from './ProxySelect.js';
import { UpstreamProxySelect } from './UpstreamProxySelect.js';
import { useClashVergeNodes } from './useClashVergeNodes.js';

interface Props {
  profiles: BrowserProfile[];
  groups: ProfileGroup[];
  onClose: () => void;
  onSaved: (
    results: Array<Result<BrowserProfile, ErrorPayload>>,
    details: { proxyChanged: boolean },
  ) => void;
}

const KEEP = '__keep__';
const ENABLED = 'enabled';
const DISABLED = 'disabled';

function parseTags(value: string): string[] {
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}

export function BatchEditDialog({ profiles, groups, onClose, onSaved }: Props) {
  const { proxies } = useStore();
  const { nodes: clashNodes, loading: clashLoading } = useClashVergeNodes();
  const [groupSelection, setGroupSelection] = useState('keep');
  const [addTags, setAddTags] = useState('');
  const [removeTags, setRemoveTags] = useState('');
  const [primaryProxy, setPrimaryProxy] = useState(KEEP);
  const [primaryUpstream, setPrimaryUpstream] = useState(KEEP);
  const [backupProxy, setBackupProxy] = useState(KEEP);
  const [backupUpstream, setBackupUpstream] = useState(KEEP);
  const [failover, setFailover] = useState(KEEP);
  const [busy, setBusy] = useState(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);
  const proxyChanged = primaryProxy !== KEEP || primaryUpstream !== KEEP ||
    backupProxy !== KEEP || backupUpstream !== KEEP || failover !== KEEP;
  const hasChanges = groupSelection !== 'keep' || Boolean(addTags.trim()) ||
    Boolean(removeTags.trim()) || proxyChanged;
  const activeCount = profiles.filter((profile) =>
    profile.status === 'running' || profile.status === 'launching').length;

  const submit = async () => {
    if (!hasChanges || busy) return;
    setBusy(true);
    try {
      const input: ProfileBatchUpdateInput = {
        profileIds: profiles.map((profile) => profile.id),
        ...(groupSelection === 'keep' ? {} : { groupId: groupSelection === 'clear' ? null : groupSelection }),
        addTags: parseTags(addTags),
        removeTags: parseTags(removeTags),
        ...(primaryProxy === KEEP ? {} : { proxyId: primaryProxy === DIRECT_PROXY_ID ? null : primaryProxy }),
        ...(primaryUpstream === KEEP ? {} : { proxyUpstreamId: primaryUpstream || null }),
        ...(backupProxy === KEEP ? {} : { backupProxyId: backupProxy || null }),
        ...(backupUpstream === KEEP ? {} : { backupProxyUpstreamId: backupUpstream || null }),
        ...(failover === KEEP ? {} : { proxyFailover: { enabled: failover === ENABLED } }),
      };
      const results = await window.shadowedge.api['profile:updateMany'](input);
      onSaved(results, { proxyChanged });
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
    }
  };

  const changePrimaryProxy = (id: string) => {
    setPrimaryProxy(id);
    if (id === DIRECT_PROXY_ID) setPrimaryUpstream(KEEP);
    else if (id === primaryUpstream) setPrimaryUpstream('');
    if (id === backupProxy) {
      setBackupProxy('');
      setBackupUpstream(KEEP);
    }
  };

  const changeBackupProxy = (id: string) => {
    setBackupProxy(id);
    if (!id) setBackupUpstream(KEEP);
    else if (id === backupUpstream) setBackupUpstream('');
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

        <div className="batch-edit-proxy-section">
          <h4>代理线路</h4>
          <p className="batch-edit-hint">未选择的线路保持原样；前置代理必须与对应出口不同。主备冲突的环境会单独失败，不影响其他环境。</p>
          {activeCount > 0 && (
            <p className="batch-edit-active-warning" role="note">
              其中 {activeCount} 个环境正在运行或启动中。本次只保存配置，不会自动停止或重启；新线路在对应环境下次启动后生效。
            </p>
          )}
          <label className="batch-edit-field">主代理（下次启动生效）
            <ProxySelect
              ariaLabel="批量修改主代理"
              value={primaryProxy}
              proxies={proxies}
              clashNodes={clashNodes}
              clashLoading={clashLoading}
              onChange={changePrimaryProxy}
              style={{ marginTop: 6 }}
              directValue={DIRECT_PROXY_ID}
              directLabel="清除主代理，改为直连"
              keepValue={KEEP}
              keepLabel="主代理保持不变"
              excludeId={backupProxy !== KEEP && backupProxy ? backupProxy : undefined}
              showProtocol={false}
              showCheck={false}
            />
          </label>
          {primaryProxy !== DIRECT_PROXY_ID && (
            <label className="batch-edit-field">主代理前置（可选）
              <UpstreamProxySelect
                ariaLabel="批量修改主代理前置"
                value={primaryUpstream}
                exitId={primaryProxy !== KEEP ? primaryProxy : undefined}
                proxies={proxies}
                clashNodes={clashNodes}
                clashLoading={clashLoading}
                onChange={setPrimaryUpstream}
                style={{ marginTop: 6 }}
                keepValue={KEEP}
                keepLabel="主代理前置保持不变"
                showCheck={false}
              />
            </label>
          )}
          <label className="batch-edit-field">备用代理（下次启动生效）
            <ProxySelect
              ariaLabel="批量修改备用代理"
              value={backupProxy}
              proxies={proxies}
              clashNodes={clashNodes}
              clashLoading={clashLoading}
              onChange={changeBackupProxy}
              style={{ marginTop: 6 }}
              directLabel="清除备用代理"
              keepValue={KEEP}
              keepLabel="备用代理保持不变"
              excludeId={primaryProxy !== KEEP ? primaryProxy : undefined}
              showProtocol={false}
              showCheck={false}
            />
          </label>
          {backupProxy !== '' && (
            <label className="batch-edit-field">备用代理前置（可选）
              <UpstreamProxySelect
                ariaLabel="批量修改备用代理前置"
                value={backupUpstream}
                exitId={backupProxy !== KEEP ? backupProxy : undefined}
                proxies={proxies}
                clashNodes={clashNodes}
                clashLoading={clashLoading}
                onChange={setBackupUpstream}
                style={{ marginTop: 6 }}
                keepValue={KEEP}
                keepLabel="备用代理前置保持不变"
                showCheck={false}
              />
            </label>
          )}
          <label className="batch-edit-field">主备自动故障切换
            <select aria-label="批量修改故障切换" value={failover} onChange={(event) => setFailover(event.target.value)}>
              <option value={KEEP}>保持不变</option>
              <option value={ENABLED}>启用：主代理无法连接时自动切换备用</option>
              <option value={DISABLED}>停用：不自动切换到备用</option>
            </select>
          </label>
          <p className="batch-edit-hint">故障切换仅对已配置备用代理的环境生效；清除主代理或备用代理时，对应前置会一并清除。</p>
        </div>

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
