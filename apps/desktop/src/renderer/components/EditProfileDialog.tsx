import { useEffect, useRef, useState } from 'react';
import { resolveProfileAppearance } from '@shadowedge/core/profile-appearance';
import type { AccountCredential, BrowserProfile } from '@shadowedge/core';
import { getBackupUpstreamIds, getProfileUpstreamIds } from '@shadowedge/core/proxy-chain';
import type { ProfileAppearance } from '@shadowedge/core/profile-appearance';
import { DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { Icon, type IconName } from './Icon.js';
import { ProxySelect } from './ProxySelect.js';
import { ProxyChainEditor } from './ProxyChainEditor.js';
import { useClashVergeNodes } from './useClashVergeNodes.js';
import { useDialogFocus } from './useDialogFocus.js';
import { ProfileAppearanceEditor } from './ProfileAppearanceEditor.js';
import { StartupUrlsEditor } from './StartupUrlsEditor.js';
import { ProfileCookieSection } from './ProfileCookieSection.js';
import { saveProfilePlatformAccount } from './profile-account-helper.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
  onSaved: () => void;
  focusFingerprint?: boolean;
}

type SectionId = 'basic' | 'managed' | 'cookie' | 'proxy' | 'advanced' | 'fingerprint';

const CUSTOM_SECTIONS: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'basic', label: '基础设置', icon: 'settings' },
  { id: 'cookie', label: 'Cookie', icon: 'cookie' },
  { id: 'proxy', label: '代理设置', icon: 'globe' },
  { id: 'advanced', label: '高级与绑定', icon: 'star' },
  { id: 'fingerprint', label: '指纹环境', icon: 'fingerprint' },
];

const MANAGED_SECTIONS: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'basic', label: '基础设置', icon: 'settings' },
  { id: 'managed', label: '托管设备', icon: 'shield' },
  { id: 'cookie', label: 'Cookie', icon: 'cookie' },
  { id: 'advanced', label: '高级与绑定', icon: 'star' },
];

function daysRemaining(expiresAt?: string): number | undefined {
  if (!expiresAt) return undefined;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return undefined;
  return Math.ceil((ms - Date.now()) / (24 * 60 * 60 * 1000));
}

function regionFromTikTokSite(siteId: string | undefined): string {
  const match = /^tiktok-([a-z]{2})$/i.exec(siteId?.trim() ?? '');
  if (!match) return '';
  return match[1]!.toUpperCase() === 'UK' ? 'GB' : match[1]!.toUpperCase();
}

export function EditProfileDialog({ profile, onClose, onSaved, focusFingerprint = false }: Props) {
  const { proxies, groups } = useStore();
  const { nodes: clashNodes, loading: clashLoading } = useClashVergeNodes();
  const [provisioningMode, setProvisioningMode] = useState(profile.provisioningMode ?? 'custom');
  const [managedDevice, setManagedDevice] = useState(profile.managedDevice);
  const [renewBusy, setRenewBusy] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionId>(
    focusFingerprint && (profile.provisioningMode ?? 'custom') !== 'managed' ? 'fingerprint' : 'basic',
  );
  const isManaged = provisioningMode === 'managed';
  const sections = isManaged ? MANAGED_SECTIONS : CUSTOM_SECTIONS;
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
  const [startupUrls, setStartupUrls] = useState<string[]>(() => [...profile.startupUrls]);
  const [notes, setNotes] = useState(profile.notes ?? '');
  const [allowMultiOpen, setAllowMultiOpen] = useState(profile.allowMultiOpen ?? true);

  // 平台账号（加密存储在 AccountRepository，仅在表单中按需更新）
  const [existingAccount, setExistingAccount] = useState<AccountCredential | undefined>(undefined);
  const [accountUsername, setAccountUsername] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountTotpSecret, setAccountTotpSecret] = useState('');

  // Cookie 区块
  const [cookiesLoading, setCookiesLoading] = useState(true);
  const [initialCookiesJson, setInitialCookiesJson] = useState('');
  const [cookiesJson, setCookiesJson] = useState('');

  // 指纹地理纠偏
  const [timezone, setTimezone] = useState(profile.fingerprint.timezone);
  const [languages, setLanguages] = useState(profile.fingerprint.languages.join(', '));
  const [latitude, setLatitude] = useState(profile.fingerprint.geolocation?.latitude.toString() ?? '');
  const [longitude, setLongitude] = useState(profile.fingerprint.geolocation?.longitude.toString() ?? '');
  const [accuracy, setAccuracy] = useState(String(profile.fingerprint.geolocation?.accuracy ?? 50));
  const [geoBusy, setGeoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
    basic: null,
    managed: null,
    cookie: null,
    proxy: null,
    advanced: null,
    fingerprint: null,
  });

  const hasPrimaryProxy = proxyId !== '' && proxyId !== DIRECT_PROXY_ID;
  const proxyInputStyle: React.CSSProperties = {
    width: '100%', padding: '8px 11px', border: '1px solid #d7dce6', borderRadius: 8, boxSizing: 'border-box',
  };
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);

  useEffect(() => {
    let cancelled = false;
    window.shadowedge.api['account:list'](profile.id)
      .then((accounts) => {
        if (cancelled) return;
        const primary = accounts[0];
        if (primary) {
          setExistingAccount(primary);
          setAccountUsername(primary.username);
        }
      })
      .catch(() => undefined);

    window.shadowedge.api['profile:exportCookies'](profile.id)
      .then((result) => {
        if (cancelled) return;
        const value = result.cookieCount > 0 ? result.cookiesJson : '';
        setInitialCookiesJson(value);
        setCookiesJson(value);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setCookiesLoading(false);
      });

    return () => { cancelled = true; };
  }, [profile.id]);

  useEffect(() => {
    if (focusFingerprint) {
      sectionRefs.current.fingerprint?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [focusFingerprint]);

  const jumpToSection = (id: SectionId) => {
    setActiveSection(id);
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const copyProfileId = async () => {
    try {
      await navigator.clipboard.writeText(profile.id);
      useStore.getState().toast('info', '已复制窗口 ID');
    } catch {
      useStore.getState().toast('warn', `窗口 ID：${profile.id}`);
    }
  };

  const renewManagedDevice = async () => {
    if (!profile.proxyId || !managedDevice || renewBusy) return;
    setRenewBusy(true);
    try {
      const renewed = await window.shadowedge.api['deviceMarket:renewProxy']({
        proxyId: profile.proxyId,
        months: 1,
      });
      const nextDevice = { ...managedDevice, expiresAt: renewed.expiresAt };
      await window.shadowedge.api['profile:update']({
        id: profile.id,
        patch: { managedDevice: nextDevice },
      });
      setManagedDevice(nextDevice);
      useStore.getState().toast('info', `托管设备已续费，新到期日：${new Date(renewed.expiresAt).toLocaleDateString('zh-CN')}`);
      onSaved();
    } catch (error) {
      toastError(error);
    } finally {
      setRenewBusy(false);
    }
  };

  const convertToCustomMode = async () => {
    if (!window.confirm('转为自定义环境后，将解除托管设备锁定并占用 1 个免费自定义额度（上限 20 个），且代理与指纹需自行维护。确定继续吗？')) {
      return;
    }
    setBusy(true);
    try {
      await window.shadowedge.api['profile:update']({
        id: profile.id,
        patch: { provisioningMode: 'custom', managedDevice: null },
      });
      setProvisioningMode('custom');
      setManagedDevice(undefined);
      useStore.getState().toast('info', '已转为自定义环境，现在可手动调整代理与地理指纹');
      onSaved();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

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
      jumpToSection('fingerprint');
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
          startupUrls,
          notes: notes.trim() || undefined,
          allowMultiOpen,
          fingerprintOverrides: {
            timezone: timezone.trim(),
            languages: parsedLanguages,
            geolocation: hasLatitude && hasLongitude ? {
              latitude: Number(latitude), longitude: Number(longitude), accuracy: Number(accuracy) || 50,
            } : undefined,
          },
        },
      });

      const accountChanged = Boolean(
        accountPassword ||
        accountTotpSecret.trim() ||
        (accountUsername.trim() && accountUsername.trim() !== (existingAccount?.username ?? '')),
      );
      if (accountChanged) {
        await saveProfilePlatformAccount({
          profileId: profile.id,
          profileName: name.trim(),
          platformTag: platformTag.trim() || undefined,
          startupUrls,
          existing: existingAccount,
          username: accountUsername,
          password: accountPassword,
          totpSecret: accountTotpSecret,
        });
      }

      if (!cookiesLoading && cookiesJson.trim() !== initialCookiesJson.trim()) {
        if (!cookiesJson.trim()) {
          await window.shadowedge.api['profile:clearCookies'](profile.id);
        } else {
          await window.shadowedge.api['profile:importCookies']({
            profileId: profile.id,
            cookiesJson: cookiesJson.trim(),
            mode: 'replace',
          });
        }
      }

      useStore.getState().toast('info', `窗口「${name.trim()}」已保存`);
      onSaved();
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
      submittingRef.current = false;
    }
  };

  return (
    <div className="dialog-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <form
        ref={dialogRef}
        className="dialog-panel bit-editor-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="编辑窗口"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bit-editor-header">
          <div className="bit-editor-title-group">
            <h3>编辑窗口{profile.displayOrder ? `（序号：${profile.displayOrder}）` : ''}</h3>
            <span className={`mode-badge${isManaged ? ' recommended' : ''}`}>
              {isManaged ? '托管设备' : '自定义'}
            </span>
            <button type="button" className="bit-link-btn" onClick={() => void copyProfileId()}>
              复制ID
            </button>
          </div>
          <button type="button" className="icon-button" aria-label="关闭编辑窗口" disabled={busy} onClick={onClose}>✕</button>
        </div>

        <div className="bit-editor-shell">
          <nav className="bit-editor-nav" aria-label="编辑窗口分区">
            {sections.map((section) => (
              <button
                key={section.id}
                type="button"
                className={`bit-editor-nav-item${activeSection === section.id ? ' active' : ''}`}
                title={section.label}
                aria-label={section.label}
                onClick={() => jumpToSection(section.id)}
              >
                <Icon name={section.icon} size={18} />
              </button>
            ))}
          </nav>

          <div ref={bodyRef} className="bit-editor-body">
            {/* 基础设置 */}
            <section
              ref={(node) => { sectionRefs.current.basic = node; }}
              className="bit-section"
              aria-label="基础设置"
            >
              <h4 className="bit-section-title">基础设置</h4>
              <div className="bit-section-card">
                <div className="bit-grid-2">
                  <label className="bit-field">
                    <span>窗口名称</span>
                    <div className="bit-input-with-counter">
                      <input
                        aria-label="编辑环境名称"
                        required
                        maxLength={100}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="请输入窗口名称"
                      />
                      {name && (
                        <button type="button" className="bit-input-clear" aria-label="清空窗口名称" onClick={() => setName('')}>✕</button>
                      )}
                      <span className="bit-input-count">{name.length}/100</span>
                    </div>
                  </label>

                  <label className="bit-field">
                    <span>标签</span>
                    <input
                      aria-label="编辑环境标签"
                      value={tags}
                      onChange={(event) => setTags(event.target.value)}
                      placeholder="多个标签用逗号分隔，如：重点, 美区"
                    />
                  </label>

                  <label className="bit-field">
                    <span>选择分组</span>
                    <select aria-label="编辑环境分组" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                      <option value="">未分组</option>
                      {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                    </select>
                  </label>

                  <label className="bit-field">
                    <span>平台</span>
                    <input
                      aria-label="编辑平台标识"
                      value={platformTag}
                      onChange={(event) => setPlatformTag(event.target.value)}
                      placeholder="amazon / shopee / tiktok / google"
                    />
                  </label>

                  <label className="bit-field">
                    <span>用户名</span>
                    <input
                      aria-label="平台登录用户名"
                      value={accountUsername}
                      onChange={(event) => setAccountUsername(event.target.value)}
                      placeholder="设置平台登录用户名"
                    />
                  </label>

                  <label className="bit-field">
                    <span>密码</span>
                    <input
                      aria-label="平台登录密码"
                      type="password"
                      autoComplete="new-password"
                      value={accountPassword}
                      onChange={(event) => setAccountPassword(event.target.value)}
                      placeholder={existingAccount ? '已加密保存，留空保持不变' : '设置平台登录密码'}
                    />
                  </label>

                  <label className="bit-field">
                    <span>2FA秘钥</span>
                    <input
                      aria-label="2FA 秘钥"
                      value={accountTotpSecret}
                      onChange={(event) => setAccountTotpSecret(event.target.value)}
                      placeholder={existingAccount?.totp ? '已加密保存，输入新秘钥可替换' : '请输入秘钥或 otpauth:// 链接'}
                    />
                  </label>

                  <div className="bit-field">
                    <span>多开设置</span>
                    <div className="bit-radio-row" role="radiogroup" aria-label="多开设置">
                      <label className="bit-radio-option">
                        <input
                          type="radio"
                          name="edit-allow-multi-open"
                          checked={allowMultiOpen}
                          onChange={() => setAllowMultiOpen(true)}
                        />
                        <span>允许</span>
                      </label>
                      <label className="bit-radio-option">
                        <input
                          type="radio"
                          name="edit-allow-multi-open"
                          checked={!allowMultiOpen}
                          onChange={() => setAllowMultiOpen(false)}
                        />
                        <span>不允许</span>
                      </label>
                    </div>
                  </div>
                </div>

                <label className="bit-field full">
                  <span>备注</span>
                  <input
                    aria-label="编辑环境备注"
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="请填写浏览器窗口备注"
                  />
                </label>

                <div className="bit-field full">
                  <span>打开指定网址</span>
                  <StartupUrlsEditor urls={startupUrls} onChange={setStartupUrls} disabled={busy} />
                </div>
              </div>
            </section>

            {/* 托管设备只读状态卡 */}
            {isManaged && (
              <section
                ref={(node) => { sectionRefs.current.managed = node; }}
                className="bit-section"
                aria-label="托管设备状态"
              >
                <h4 className="bit-section-title">托管设备（系统自动保障）</h4>
                <div className="bit-section-card managed-status-card">
                  <div className="managed-status-head">
                    <div>
                      <strong>{managedDevice?.region ?? '官方托管设备'}</strong>
                      <p>独享纯净 IP 与指纹（{profile.fingerprint.platform} · {profile.fingerprint.timezone}）已自动对齐并锁定。</p>
                    </div>
                    {(() => {
                      const left = daysRemaining(managedDevice?.expiresAt);
                      if (left === undefined) return <span className="managed-pill idle">运行中</span>;
                      if (left <= 0) return <span className="managed-pill expired">已到期</span>;
                      if (left <= 7) return <span className="managed-pill expiring">剩 {left} 天</span>;
                      return <span className="managed-pill idle">剩 {left} 天</span>;
                    })()}
                  </div>
                  <div className="managed-status-meta">
                    <span>套餐编号：{managedDevice?.skuCode ?? '—'}</span>
                    <span>到期时间：{managedDevice?.expiresAt ? new Date(managedDevice.expiresAt).toLocaleDateString('zh-CN') : '—'}</span>
                    <span>续费方式：{managedDevice?.autoRenew ? '到期自动续费' : '手动续费'}</span>
                  </div>
                  <div className="managed-status-actions">
                    {profile.proxyId && managedDevice && (
                      <button type="button" className="button primary small" disabled={busy || renewBusy} onClick={() => void renewManagedDevice()}>
                        {renewBusy ? '续费中…' : '续费 1 个月'}
                      </button>
                    )}
                    <button type="button" className="button small" disabled={busy || renewBusy} onClick={() => void convertToCustomMode()}>
                      转为自定义环境
                    </button>
                  </div>
                </div>
              </section>
            )}

            {/* Cookie */}
            <section
              ref={(node) => { sectionRefs.current.cookie = node; }}
              className="bit-section"
              aria-label="Cookie 设置"
            >
              <h4 className="bit-section-title">Cookie</h4>
              <div className="bit-section-card">
                <ProfileCookieSection
                  value={cookiesJson}
                  onChange={setCookiesJson}
                  loading={cookiesLoading}
                  disabled={busy}
                  profileName={name || profile.name}
                />
              </div>
            </section>

            {/* 代理设置（仅自定义环境可编辑） */}
            {!isManaged && (
            <section
              ref={(node) => { sectionRefs.current.proxy = node; }}
              className="bit-section"
              aria-label="代理设置"
            >
              <h4 className="bit-section-title">代理设置</h4>
              <div className="bit-section-card">
                <div className="bit-field full">
                  <span>主代理（下次启动生效）</span>
                  <ProxySelect
                    ariaLabel="编辑环境代理"
                    checkUpstreamIds={proxyUpstreamIds}
                    style={proxyInputStyle}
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
                  <p className="bit-field-hint info">直连可作为主线路，并允许保留备用代理；仅在主线路连接失败时切换。</p>
                )}
                {hasPrimaryProxy && (
                  <div className="bit-field full">
                    <span>主代理前置链（可选，下次启动生效）</span>
                    <ProxyChainEditor
                      ariaPrefix="编辑主代理前置"
                      style={proxyInputStyle}
                      exitId={proxyId}
                      upstreamIds={proxyUpstreamIds}
                      onChange={setProxyUpstreamIds}
                      proxies={proxies}
                      clashNodes={clashNodes}
                      clashLoading={clashLoading}
                    />
                  </div>
                )}
                <div className="bit-field full">
                  <span>备用代理（下次启动生效）</span>
                  <ProxySelect
                    ariaLabel="编辑备用代理"
                    checkUpstreamIds={backupProxyUpstreamIds}
                    style={proxyInputStyle}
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
                {backupProxyId && (
                  <>
                    <div className="bit-field full">
                      <span>备用代理前置链（可选，下次启动生效）</span>
                      <ProxyChainEditor
                        ariaPrefix="编辑备用代理前置"
                        style={proxyInputStyle}
                        exitId={backupProxyId}
                        upstreamIds={backupProxyUpstreamIds}
                        onChange={setBackupProxyUpstreamIds}
                        proxies={proxies}
                        clashNodes={clashNodes}
                        clashLoading={clashLoading}
                      />
                    </div>
                    <label className="bit-checkbox-row">
                      <input type="checkbox" checked={autoFailover} onChange={(event) => setAutoFailover(event.target.checked)} />
                      <span>主代理无法连接时自动切换</span>
                    </label>
                    <p className="bit-field-hint info">
                      {backupProxyId === LOCAL_BACKUP_PROXY_ID
                        ? '主代理失败时经本机代理访问，不会直连，无需填写地址。'
                        : '备用代理不可用时不会静默直连；Clash 节点使用独立线路，不修改 Clash Verge 全局节点。'}
                    </p>
                  </>
                )}
              </div>
            </section>
            )}

            {/* 高级与绑定 */}
            <section
              ref={(node) => { sectionRefs.current.advanced = node; }}
              className="bit-section"
              aria-label="高级与绑定"
            >
              <h4 className="bit-section-title">高级与绑定</h4>
              <div className="bit-section-card">
                <ProfileAppearanceEditor value={appearance} fallbackName={name.trim()} onChange={setAppearance} />
                <div className="bit-grid-2" style={{ marginTop: 12 }}>
                  <label className="bit-field">
                    <span>Lankun Profile ID</span>
                    <input
                      aria-label="编辑 Lankun Profile ID"
                      value={lankunProfileId}
                      onChange={(event) => setLankunProfileId(event.target.value)}
                      placeholder="云端 Profile ID（可选）"
                    />
                  </label>
                  <label className="bit-field">
                    <span>TikTok Shop ID</span>
                    <input
                      aria-label="编辑 TikTok Shop ID"
                      value={tiktokShopId}
                      onChange={(event) => setTiktokShopId(event.target.value)}
                      placeholder="店铺 ID（可选）"
                    />
                  </label>
                  <label className="bit-field">
                    <span>TikTok 店铺地区</span>
                    <input
                      aria-label="编辑 TikTok 店铺地区"
                      value={shopRegion}
                      onChange={(event) => setShopRegion(event.target.value)}
                      placeholder="GB / US"
                      maxLength={2}
                    />
                  </label>
                </div>
              </div>
            </section>

            {/* 指纹环境（仅自定义环境可编辑） */}
            {!isManaged && (
            <section
              ref={(node) => { sectionRefs.current.fingerprint = node; }}
              className="bit-section"
              aria-label="指纹环境设置"
            >
              <h4 className="bit-section-title">指纹环境</h4>
              <div className="bit-section-card">
                <div className="fingerprint-environment-heading">
                  <div>
                    <strong>地理一致性纠偏</strong>
                    <p>修正出口与浏览器的地理一致性，下次启动生效。</p>
                  </div>
                  <button type="button" className="button small" disabled={!hasPrimaryProxy || geoBusy || busy} onClick={() => void applyProxyEnvironment()}>
                    {geoBusy ? '读取出口中…' : '跟随主代理出口'}
                  </button>
                </div>
                <div className="bit-grid-2">
                  <label className="bit-field">
                    <span>时区（IANA）</span>
                    <input
                      aria-label="指纹时区"
                      list={`fingerprint-timezones-${profile.id}`}
                      autoFocus={focusFingerprint}
                      data-dialog-initial-focus={focusFingerprint ? true : undefined}
                      value={timezone}
                      onChange={(event) => setTimezone(event.target.value)}
                      placeholder="Europe/Berlin"
                    />
                    <datalist id={`fingerprint-timezones-${profile.id}`}>
                      {['Europe/Berlin', 'Europe/London', 'Europe/Paris', 'America/New_York', 'America/Los_Angeles',
                        'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Australia/Sydney'].map((zone) => <option key={zone} value={zone} />)}
                    </datalist>
                  </label>
                  <label className="bit-field">
                    <span>浏览器语言（英文逗号分隔）</span>
                    <input
                      aria-label="浏览器语言"
                      value={languages}
                      onChange={(event) => setLanguages(event.target.value)}
                      placeholder="de-DE, de, en-US"
                    />
                  </label>
                  <label className="bit-field">
                    <span>纬度（可选）</span>
                    <input
                      aria-label="指纹纬度"
                      type="number"
                      step="any"
                      min={-90}
                      max={90}
                      value={latitude}
                      onChange={(event) => setLatitude(event.target.value)}
                      placeholder="52.52000"
                    />
                  </label>
                  <label className="bit-field">
                    <span>经度（可选）</span>
                    <input
                      aria-label="指纹经度"
                      type="number"
                      step="any"
                      min={-180}
                      max={180}
                      value={longitude}
                      onChange={(event) => setLongitude(event.target.value)}
                      placeholder="13.40500"
                    />
                  </label>
                </div>
                <div className="fingerprint-environment-footer">
                  <span>种子、UA、硬件与噪声核心保持锁定，避免环境变脸。</span>
                  {(latitude || longitude || profile.fingerprint.geolocation) && (
                    <button type="button" className="bit-link-btn danger" onClick={() => { setLatitude(''); setLongitude(''); }}>清除地理坐标</button>
                  )}
                </div>
              </div>
            </section>
            )}
          </div>
        </div>

        <div className="bit-editor-footer">
          <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy || !name.trim()}>
            {busy ? '保存中…' : '保存修改'}
          </button>
        </div>
      </form>
    </div>
  );
}
