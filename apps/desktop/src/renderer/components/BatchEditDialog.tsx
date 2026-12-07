import { useRef, useState } from 'react';
import type {
  BrowserProfile, ErrorPayload, PlatformPolicy, ProfileBatchPlatformUpdate,
  ProfileBatchUpdateInput, ProfileGroup, Result,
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
  policies: PlatformPolicy[];
  onClose: () => void;
  onSaved: (
    results: Array<Result<BrowserProfile, ErrorPayload>>,
    details: { proxyChanged: boolean; startupChanged: boolean; platformChanged: boolean },
  ) => void;
}

const KEEP = '__keep__';
const ENABLED = 'enabled';
const DISABLED = 'disabled';
const APPEND = 'append';
const REPLACE = 'replace';
const CLEAR = 'clear';
const DETACH_SITE = 'detach-site';
const CLEAR_PLATFORM = 'clear-platform';
const CUSTOM_TAG = 'custom-tag';
const TAG_PREFIX = 'tag:';
const SITE_PREFIX = 'site:';

function parseTags(value: string): string[] {
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}

function parseStartupUrls(value: string): string[] {
  return value.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
}

function parsePlatformUpdate(mode: string, customTag: string): ProfileBatchPlatformUpdate | undefined {
  if (mode === KEEP) return undefined;
  if (mode === DETACH_SITE) return { action: 'detachSite' };
  if (mode === CLEAR_PLATFORM) return { action: 'clear' };
  if (mode === CUSTOM_TAG) {
    const platformTag = customTag.trim();
    return platformTag ? { action: 'setTag', platformTag } : undefined;
  }
  if (mode.startsWith(TAG_PREFIX)) {
    const platformTag = mode.slice(TAG_PREFIX.length);
    return platformTag ? { action: 'setTag', platformTag } : undefined;
  }
  if (mode.startsWith(SITE_PREFIX)) {
    const siteId = mode.slice(SITE_PREFIX.length);
    return siteId ? { action: 'setSite', siteId } : undefined;
  }
  return undefined;
}

export function BatchEditDialog({ profiles, groups, policies, onClose, onSaved }: Props) {
  const { proxies } = useStore();
  const { nodes: clashNodes, loading: clashLoading } = useClashVergeNodes();
  const [groupSelection, setGroupSelection] = useState('keep');
  const [addTags, setAddTags] = useState('');
  const [removeTags, setRemoveTags] = useState('');
  const [platformMode, setPlatformMode] = useState(KEEP);
  const [customPlatformTag, setCustomPlatformTag] = useState('');
  const [startupMode, setStartupMode] = useState(KEEP);
  const [startupText, setStartupText] = useState('');
  const [primaryProxy, setPrimaryProxy] = useState(KEEP);
  const [primaryUpstream, setPrimaryUpstream] = useState(KEEP);
  const [backupProxy, setBackupProxy] = useState(KEEP);
  const [backupUpstream, setBackupUpstream] = useState(KEEP);
  const [failover, setFailover] = useState(KEEP);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);
  const proxyChanged = primaryProxy !== KEEP || primaryUpstream !== KEEP ||
    backupProxy !== KEEP || backupUpstream !== KEEP || failover !== KEEP;
  const startupUrls = parseStartupUrls(startupText);
  const startupChanged = startupMode === CLEAR ||
    ((startupMode === APPEND || startupMode === REPLACE) && startupUrls.length > 0);
  const startupInvalid = (startupMode === APPEND || startupMode === REPLACE) && startupUrls.length === 0;
  const platformUpdate = parsePlatformUpdate(platformMode, customPlatformTag);
  const platformChanged = platformUpdate !== undefined;
  const platformInvalid = platformMode !== KEEP && platformUpdate === undefined;
  const hasChanges = groupSelection !== 'keep' || Boolean(addTags.trim()) ||
    Boolean(removeTags.trim()) || platformMode !== KEEP || startupMode !== KEEP || proxyChanged;
  const canSubmit = hasChanges && !startupInvalid && !platformInvalid;
  const selectedSite = platformUpdate?.action === 'setSite'
    ? policies.flatMap((policy) => policy.sites).find((site) => site.id === platformUpdate.siteId)
    : undefined;
  const activeCount = profiles.filter((profile) =>
    profile.status === 'running' || profile.status === 'launching').length;

  const submit = async () => {
    if (!canSubmit || busy || submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      const input: ProfileBatchUpdateInput = {
        profileIds: profiles.map((profile) => profile.id),
        ...(groupSelection === 'keep' ? {} : { groupId: groupSelection === 'clear' ? null : groupSelection }),
        addTags: parseTags(addTags),
        removeTags: parseTags(removeTags),
        ...(platformUpdate ? { platform: platformUpdate } : {}),
        ...(startupMode === APPEND && startupUrls.length > 0 ? { addStartupUrls: startupUrls } : {}),
        ...(startupMode === REPLACE && startupUrls.length > 0 ? { startupUrls } : {}),
        ...(startupMode === CLEAR ? { startupUrls: [] } : {}),
        ...(primaryProxy === KEEP ? {} : { proxyId: primaryProxy === DIRECT_PROXY_ID ? null : primaryProxy }),
        ...(primaryUpstream === KEEP ? {} : { proxyUpstreamId: primaryUpstream || null }),
        ...(backupProxy === KEEP ? {} : { backupProxyId: backupProxy || null }),
        ...(backupUpstream === KEEP ? {} : { backupProxyUpstreamId: backupUpstream || null }),
        ...(failover === KEEP ? {} : { proxyFailover: { enabled: failover === ENABLED } }),
      };
      const results = await window.shadowedge.api['profile:updateMany'](input);
      onSaved(results, { proxyChanged, startupChanged, platformChanged });
      onClose();
    } catch (error) {
      toastError(error);
      submittingRef.current = false;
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
        {activeCount > 0 && (
          <p className="batch-edit-active-warning" role="note">
            其中 {activeCount} 个环境正在运行或启动中。本次只保存配置，不会自动停止或重启；线路、启动页和平台站点策略的变更（如有）在对应环境下次启动后生效。
          </p>
        )}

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

        <div className="batch-edit-section">
          <h4>平台与站点策略</h4>
          <label className="batch-edit-field">批量修改平台站点
            <select aria-label="批量修改平台站点" value={platformMode}
              onChange={(event) => setPlatformMode(event.target.value)}>
              <option value={KEEP}>平台与站点保持不变</option>
              <option value={DETACH_SITE}>解除站点关联，保留平台标签</option>
              <option value={CLEAR_PLATFORM}>清除平台标签与站点关联</option>
              <option value={CUSTOM_TAG}>设置自定义平台标识…</option>
              {policies.map((policy) => (
                <optgroup key={policy.tag} label={policy.label}>
                  <option value={`${TAG_PREFIX}${policy.tag}`}>仅设为{policy.label}，不绑定站点</option>
                  {policy.sites.map((site) => (
                    <option key={site.id} value={`${SITE_PREFIX}${site.id}`}>
                      {site.label} · 出口 {site.countryCodes.join('/')}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          {platformMode === CUSTOM_TAG && (
            <label className="batch-edit-field">自定义平台标识
              <input aria-label="批量自定义平台标识" value={customPlatformTag} maxLength={64}
                aria-invalid={platformInvalid} onChange={(event) => setCustomPlatformTag(event.target.value)}
                placeholder="例如 facebook / google" />
            </label>
          )}
          <p className="batch-edit-hint">
            {selectedSite
              ? `将绑定${selectedSite.label}并使用当前平台策略；下次启动时校验代理出口国家/地区（${selectedSite.countryCodes.join('/')}）。只更新站点绑定，不会自动替换启动页、指纹或登录态。`
              : platformUpdate?.action === 'setTag'
                ? '将设置平台标签并解除原有站点绑定和固定策略版本；不会改动启动页、指纹或登录态。'
                : platformMode === DETACH_SITE
                  ? '保留各环境已有平台标签，清除站点绑定和固定策略版本；启动时不再执行站点地区校验。'
                  : platformMode === CLEAR_PLATFORM
                    ? '清除平台标签、站点绑定和固定策略版本；环境回到通用管理，不影响启动页、指纹或登录态。'
                    : '未选择修改方式时保持原平台、站点和历史策略版本。'}
          </p>
          {platformInvalid && (
            <p className="batch-edit-field-error" role="alert">请输入 1–64 个字符的平台标识。</p>
          )}
        </div>

        <div className="batch-edit-section">
          <h4>启动页面</h4>
          <label className="batch-edit-field">批量修改启动页
            <select aria-label="批量修改启动页面" value={startupMode} onChange={(event) => setStartupMode(event.target.value)}>
              <option value={KEEP}>启动页保持不变</option>
              <option value={APPEND}>追加启动页（保留已有页面和站点关联）</option>
              <option value={REPLACE}>替换为以下启动页（默认解除站点关联）</option>
              <option value={CLEAR}>清空全部启动页（默认解除站点关联）</option>
            </select>
          </label>
          {(startupMode === APPEND || startupMode === REPLACE) && (
            <label className="batch-edit-field">启动页 URL（每行一个）
              <textarea aria-label="批量启动页面 URL" value={startupText} onChange={(event) => setStartupText(event.target.value)}
                placeholder="https://example.com/dashboard" spellCheck={false} aria-invalid={startupInvalid} />
            </label>
          )}
          <p className="batch-edit-hint">
            {startupMode === APPEND
              ? '追加时自动去重并保留一键站点关联；单个环境超过 20 个页面时只失败该环境。'
              : startupMode === REPLACE || startupMode === CLEAR
                ? selectedSite
                  ? '启动页将按所选方式保存；上方显式选择的新站点绑定会保留，不会因替换或清空启动页被自动解除。'
                  : '未另选站点时，这会解除所选环境当前的一键站点关联；平台标签、指纹和登录态不变，变更在下次启动后生效。'
                : '每个环境最多 20 个 HTTP(S) 页面；未选择修改方式时保持原启动页。'}
          </p>
          {(startupMode === APPEND || startupMode === REPLACE) && startupUrls.length === 0 && (
            <p className="batch-edit-field-error" role="alert">请至少输入一个 URL；如需移除全部页面，请选择“清空全部启动页”。</p>
          )}
        </div>

        <div className="batch-edit-section">
          <h4>代理线路</h4>
          <p className="batch-edit-hint">未选择的线路保持原样；前置代理必须与对应出口不同。主备冲突的环境会单独失败，不影响其他环境。</p>
          <div className="batch-edit-field">主代理（下次启动生效）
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
          </div>
          {primaryProxy !== DIRECT_PROXY_ID && (
            <div className="batch-edit-field">主代理前置（可选）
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
            </div>
          )}
          <div className="batch-edit-field">备用代理（下次启动生效）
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
          </div>
          {backupProxy !== '' && (
            <div className="batch-edit-field">备用代理前置（可选）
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
            </div>
          )}
          <label className="batch-edit-field">主备自动故障切换
            <select aria-label="批量修改故障切换" value={failover} onChange={(event) => setFailover(event.target.value)}>
              <option value={KEEP}>保持不变</option>
              <option value={ENABLED}>启用：主代理无法连接时自动切换备用</option>
              <option value={DISABLED}>停用：不自动切换到备用</option>
            </select>
          </label>
          <p className="batch-edit-hint">批量选择单个前置会替换环境已有的多级链；选择“保持不变”则完整保留原链路。清除主代理或备用代理时，对应前置会一并清除。</p>
        </div>

        <div className="dialog-actions batch-edit-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={busy || !canSubmit}>
            {busy ? '正在应用…' : `应用到 ${profiles.length} 个环境`}
          </button>
        </div>
      </form>
    </div>
  );
}
