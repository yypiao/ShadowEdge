import { useRef, useState } from 'react';
import { resolveProfileAppearance } from '@shadowedge/core/profile-appearance';
import type { BrowserProfile } from '@shadowedge/core';
import { getBackupUpstreamIds, getProfileUpstreamIds } from '@shadowedge/core/proxy-chain';
import type { ProfileAppearance } from '@shadowedge/core/profile-appearance';
import { DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { ProxySelect } from './ProxySelect.js';
import { ProxyChainEditor } from './ProxyChainEditor.js';
import { useClashVergeNodes } from './useClashVergeNodes.js';
import { useDialogFocus } from './useDialogFocus.js';
import { ProfileAppearanceEditor } from './ProfileAppearanceEditor.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
  onSaved: () => void;
  focusFingerprint?: boolean;
}

function regionFromTikTokSite(siteId: string | undefined): string {
  const match = /^tiktok-([a-z]{2})$/i.exec(siteId?.trim() ?? '');
  if (!match) return '';
  return match[1]!.toUpperCase() === 'UK' ? 'GB' : match[1]!.toUpperCase();
}

export function EditProfileDialog({ profile, onClose, onSaved, focusFingerprint = false }: Props) {
  const { proxies, groups } = useStore();
  const { nodes: clashNodes, loading: clashLoading } = useClashVergeNodes();
  const [name, setName] = useState(profile.name);
  const [appearance, setAppearance] = useState<ProfileAppearance>(resolveProfileAppearance(profile));
  const [platformTag, setPlatformTag] = useState(profile.platformTag ?? '');
  const [lankunProfileId, setLankunProfileId] = useState(profile.lankunProfileId ?? '');
  const [tiktokShopId, setTiktokShopId] = useState(profile.tiktokShopId ?? profile.shopId ?? '');
  const [shopRegion, setShopRegion] = useState(
    profile.shopRegion ?? profile.region ?? regionFromTikTokSite(profile.platformSiteId),
  );
  const [proxyId, setProxyId] = useState(profile.proxyId ?? DIRECT_PROXY_ID);
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<string[]>(() => getProfileUpstreamIds(profile));
  const [backupProxyId, setBackupProxyId] = useState(profile.backupProxyId ?? '');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<string[]>(
    () => getBackupUpstreamIds(profile),
  );
  const [autoFailover, setAutoFailover] = useState(profile.proxyFailover?.enabled ?? true);
  const [groupId, setGroupId] = useState(profile.groupId ?? '');
  const [tags, setTags] = useState(profile.tags.join(', '));
  const [startupUrls, setStartupUrls] = useState(profile.startupUrls.join('\n'));
  const [notes, setNotes] = useState(profile.notes ?? '');
  const [timezone, setTimezone] = useState(profile.fingerprint.timezone);
  const [languages, setLanguages] = useState(profile.fingerprint.languages.join(', '));
  const [latitude, setLatitude] = useState(profile.fingerprint.geolocation?.latitude.toString() ?? '');
  const [longitude, setLongitude] = useState(profile.fingerprint.geolocation?.longitude.toString() ?? '');
  const [accuracy, setAccuracy] = useState(String(profile.fingerprint.geolocation?.accuracy ?? 50));
  const [geoBusy, setGeoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const hasPrimaryProxy = proxyId !== '' && proxyId !== DIRECT_PROXY_ID;
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);

  const applyProxyEnvironment = async () => {
    if (!hasPrimaryProxy) return;
    setGeoBusy(true);
    try {
      const suggestion = await window.shadowedge.api['fingerprint:resolveProxyOverrides']({
        proxyId, proxyUpstreamIds,
      });
      if (suggestion.timezone) setTimezone(suggestion.timezone);
      if (suggestion.languages) setLanguages(suggestion.languages.join(', '));
      setLatitude(suggestion.geolocation?.latitude.toString() ?? '');
      setLongitude(suggestion.geolocation?.longitude.toString() ?? '');
      setAccuracy(String(suggestion.geolocation?.accuracy ?? 50));
      useStore.getState().toast('info', '已读取主代理出口地理信息，请确认后保存');
    } catch (error) {
      toastError(error);
    } finally {
      setGeoBusy(false);
    }
  };

  const submit = async () => {
    if (submittingRef.current) return;
    const parsedLanguages = languages.split(',').map((language) => language.trim()).filter(Boolean);
    const hasLatitude = Boolean(latitude.trim());
    const hasLongitude = Boolean(longitude.trim());
    if (!timezone.trim() || parsedLanguages.length === 0 || hasLatitude !== hasLongitude) {
      useStore.getState().toast('warn', '请填写有效时区和语言；经纬度需要同时填写或同时留空');
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      await window.shadowedge.api['profile:update']({
        id: profile.id,
        patch: {
          name: name.trim(),
          appearance,
          platformTag: platformTag.trim() || null,
          lankunProfileId: lankunProfileId.trim() || null,
          tiktokShopId: tiktokShopId.trim() || null,
          shopRegion: shopRegion.trim() || null,
          proxyId: proxyId || DIRECT_PROXY_ID,
          proxyUpstreamIds,
          proxyUpstreamId: proxyUpstreamIds.at(-1),
          backupProxyId: backupProxyId || undefined,
          backupProxyUpstreamIds,
          backupProxyUpstreamId: backupProxyUpstreamIds.at(-1),
          proxyFailover: { enabled: autoFailover },
          groupId: groupId || null,
          tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
          startupUrls: startupUrls.split('\n').map((url) => url.trim()).filter(Boolean),
          notes: notes.trim() || undefined,
          fingerprintOverrides: {
            timezone: timezone.trim(),
            languages: parsedLanguages,
            geolocation: hasLatitude && hasLongitude ? {
              latitude: Number(latitude), longitude: Number(longitude), accuracy: Number(accuracy) || 50,
            } : undefined,
          },
        },
      });
      useStore.getState().toast('info', `环境「${name.trim()}」已保存`);
      onSaved();
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
      submittingRef.current = false;
    }
  };

  const input: React.CSSProperties = {
    width: '100%', padding: 9, border: '1px solid #d1d5db', borderRadius: 6,
    boxSizing: 'border-box', marginTop: 5,
  };
  const label: React.CSSProperties = { display: 'block', fontSize: 12, marginTop: 14 };

  return (
    <div className="dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }} onClick={() => { if (!busy) onClose(); }}>
      <form ref={dialogRef} className="dialog-panel" role="dialog" aria-modal="true" aria-label="编辑环境" onSubmit={(event) => { event.preventDefault(); void submit(); }} onClick={(event) => event.stopPropagation()} style={{ width: 520, maxHeight: '85vh', overflow: 'auto', padding: 24, borderRadius: 12, background: '#fff' }}>
        <h3 style={{ marginTop: 0 }}>编辑环境</h3>
        <label style={label}>环境名称
          <input aria-label="编辑环境名称" required style={input} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label style={label}>平台标识
          <input aria-label="编辑平台标识" style={input} value={platformTag} onChange={(event) => setPlatformTag(event.target.value)} placeholder="amazon / shopee / tiktok" />
        </label>
        <label style={label}>Lankun Profile ID（TikTok 自动提交绑定）
          <input aria-label="编辑 Lankun Profile ID" style={input} value={lankunProfileId}
            onChange={(event) => setLankunProfileId(event.target.value)} placeholder="云端 Profile ID（可选）" />
        </label>
        <label style={label}>TikTok Shop ID
          <input aria-label="编辑 TikTok Shop ID" style={input} value={tiktokShopId}
            onChange={(event) => setTiktokShopId(event.target.value)} placeholder="店铺 ID（与地区至少填写一项）" />
        </label>
        <label style={label}>TikTok 店铺地区
          <input aria-label="编辑 TikTok 店铺地区" style={input} value={shopRegion}
            onChange={(event) => setShopRegion(event.target.value)} placeholder="GB / US" maxLength={2} />
          <div style={{ marginTop: 5, fontSize: 11, color: '#64748b' }}>
            保存生成任务前需通过云端 Profile ID、店铺 ID 或地区正向确认环境；地区可来自已选 TikTok 站点，不能从名称或备注猜测。
          </div>
        </label>
        <label style={label}>环境分组
          <select aria-label="编辑环境分组" style={input} value={groupId} onChange={(event) => setGroupId(event.target.value)}>
            <option value="">未分组</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
        <label style={label}>环境标签（逗号分隔）
          <input aria-label="编辑环境标签" style={input} value={tags} onChange={(event) => setTags(event.target.value)} placeholder="重点, 美区, 已验证" />
        </label>
        <ProfileAppearanceEditor value={appearance} fallbackName={name.trim()} onChange={setAppearance} />
        <div style={label}>主代理（下次启动生效）
          <ProxySelect
            ariaLabel="编辑环境代理"
            checkUpstreamIds={proxyUpstreamIds}
            style={input}
            value={proxyId}
            directValue={DIRECT_PROXY_ID}
            proxies={proxies}
            clashNodes={clashNodes}
            clashLoading={clashLoading}
            showProtocol={false}
            onChange={(id) => {
              setProxyId(id);
              setProxyUpstreamIds((current) => current.filter((upstreamId) => upstreamId !== id));
              if (id && id === backupProxyId) {
                setBackupProxyId('');
                setBackupProxyUpstreamIds([]);
              }
              if (!id || id === DIRECT_PROXY_ID) {
                setProxyUpstreamIds([]);
              }
            }}
          />
        </div>
        {!hasPrimaryProxy && (
          <div style={{ marginTop: 5, fontSize: 11, color: '#1976d2' }}>
            直连可作为主线路，并允许保留备用代理；仅在主线路连接失败时切换。
          </div>
        )}
        {hasPrimaryProxy && <div style={label}>主代理前置链（可选，下次启动生效）
          <ProxyChainEditor ariaPrefix="编辑主代理前置" style={input} exitId={proxyId}
            upstreamIds={proxyUpstreamIds} onChange={setProxyUpstreamIds}
            proxies={proxies} clashNodes={clashNodes} clashLoading={clashLoading} />
        </div>}
        <div style={label}>备用代理（下次启动生效）
          <ProxySelect
            ariaLabel="编辑备用代理"
            checkUpstreamIds={backupProxyUpstreamIds}
            style={input}
            value={backupProxyId}
            proxies={proxies}
            clashNodes={clashNodes}
            clashLoading={clashLoading}
            showProtocol={false}
            onChange={(id) => {
              setBackupProxyId(id);
              setBackupProxyUpstreamIds((current) => current.filter((upstreamId) => upstreamId !== id));
              if (!id) setBackupProxyUpstreamIds([]);
            }}
            directLabel="不配置备用代理"
            excludeId={proxyId}
          />
        </div>
        {backupProxyId && <div style={label}>备用代理前置链（可选，下次启动生效）
          <ProxyChainEditor ariaPrefix="编辑备用代理前置" style={input} exitId={backupProxyId}
            upstreamIds={backupProxyUpstreamIds} onChange={setBackupProxyUpstreamIds}
            proxies={proxies} clashNodes={clashNodes} clashLoading={clashLoading} />
        </div>}
        {backupProxyId && <label style={{ display: 'block', marginTop: 10, fontSize: 12, color: '#475569' }}>
          <input type="checkbox" checked={autoFailover} onChange={(event) => setAutoFailover(event.target.checked)} /> 主代理无法连接时自动切换
          <div style={{ marginTop: 5, color: '#1976d2' }}>
            {backupProxyId === LOCAL_BACKUP_PROXY_ID
              ? '主代理失败时经本机代理访问，不会直连，无需填写地址；顶部显示备用状态，出口 IP 在代理链路中查看。'
              : '备用代理不可用时不会静默直连；Clash 节点使用独立线路，不修改 Clash Verge 全局节点。'}
          </div>
        </label>}
        <section className="fingerprint-environment-panel" aria-label="指纹环境设置">
          <div className="fingerprint-environment-heading">
            <div>
              <h4>指纹环境</h4>
              <p>修正出口与浏览器的地理一致性，下次启动生效。</p>
            </div>
            <button type="button" disabled={!hasPrimaryProxy || geoBusy || busy} onClick={() => void applyProxyEnvironment()}>
              {geoBusy ? '读取出口中…' : '跟随主代理出口'}
            </button>
          </div>
          <label style={label}>时区（IANA）
            <input aria-label="指纹时区" list={`fingerprint-timezones-${profile.id}`} autoFocus={focusFingerprint}
              data-dialog-initial-focus={focusFingerprint ? true : undefined}
              style={input} value={timezone} onChange={(event) => setTimezone(event.target.value)} placeholder="Europe/Berlin" />
            <datalist id={`fingerprint-timezones-${profile.id}`}>
              {['Europe/Berlin', 'Europe/London', 'Europe/Paris', 'America/New_York', 'America/Los_Angeles',
                'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Australia/Sydney'].map((zone) => <option key={zone} value={zone} />)}
            </datalist>
          </label>
          <label style={label}>浏览器语言（按优先级，英文逗号分隔）
            <input aria-label="浏览器语言" style={input} value={languages} onChange={(event) => setLanguages(event.target.value)} placeholder="de-DE, de, en-US" />
          </label>
          <div className="fingerprint-coordinate-grid">
            <label style={label}>纬度（可选）
              <input aria-label="指纹纬度" type="number" step="any" min={-90} max={90} style={input} value={latitude} onChange={(event) => setLatitude(event.target.value)} placeholder="52.52000" />
            </label>
            <label style={label}>经度（可选）
              <input aria-label="指纹经度" type="number" step="any" min={-180} max={180} style={input} value={longitude} onChange={(event) => setLongitude(event.target.value)} placeholder="13.40500" />
            </label>
          </div>
          <div className="fingerprint-environment-footer">
            <span>种子、UA、硬件与噪声核心保持锁定。</span>
            {(latitude || longitude || profile.fingerprint.geolocation) && (
              <button type="button" onClick={() => { setLatitude(''); setLongitude(''); }}>清除地理坐标</button>
            )}
          </div>
        </section>
        <label style={label}>启动页面（每行一个）
          <textarea aria-label="编辑启动页面" style={{ ...input, minHeight: 84, resize: 'vertical' }} value={startupUrls} onChange={(event) => setStartupUrls(event.target.value)} />
        </label>
        <label style={label}>备注
          <textarea aria-label="编辑环境备注" style={{ ...input, minHeight: 64, resize: 'vertical' }} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </label>
        <p style={{ color: '#777', fontSize: 11 }}>仅开放上方地理纠偏项；核心指纹身份和本地存储路径不可编辑，避免环境彻底变脸或数据错绑。</p>
        <div className="dialog-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" disabled={busy || !name.trim()}>{busy ? '保存中…' : '保存修改'}</button>
        </div>
      </form>
    </div>
  );
}
