import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_PROFILE_APPEARANCE } from '@shadowedge/core/profile-appearance';
import { FREE_CUSTOM_PROFILE_LIMIT, type ProfileProvisioningMode } from '@shadowedge/core/profile-provisioning';
import type {
  FingerprintProfile,
  ManagedDeviceBinding,
  PlatformPolicy,
} from '@shadowedge/core';
import type { ProfileAppearance } from '@shadowedge/core/profile-appearance';
import { ProxySelect } from './ProxySelect.js';
import { ProxyChainEditor } from './ProxyChainEditor.js';
import { useClashVergeNodes } from './useClashVergeNodes.js';
import { useDialogFocus } from './useDialogFocus.js';
import {
  DEFAULT_PROFILE_BACKUP_PROXY_ID,
  DEFAULT_PROFILE_PROXY_ID,
  DIRECT_PROXY_ID,
  LOCAL_BACKUP_PROXY_ID,
} from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { Icon, type IconName } from './Icon.js';
import { ProfileAppearanceEditor } from './ProfileAppearanceEditor.js';
import { StartupUrlsEditor } from './StartupUrlsEditor.js';
import { ProfileCookieSection } from './ProfileCookieSection.js';
import { ManagedDevicePicker, type ManagedDeviceSelection } from './ManagedDevicePicker.js';
import { saveProfilePlatformAccount } from './profile-account-helper.js';

const FP_PLATFORMS = [
  { value: 'host', label: '跟随宿主机（推荐）' },
  { value: 'windows', label: 'Windows' },
  { value: 'macos', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
] as const;
type FpPlatform = (typeof FP_PLATFORMS)[number]['value'];

type SectionId = 'basic' | 'managed' | 'cookie' | 'proxy' | 'advanced' | 'fingerprint';

const MANAGED_SECTIONS: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'basic', label: '基础设置', icon: 'settings' },
  { id: 'managed', label: '托管设备', icon: 'shield' },
  { id: 'cookie', label: 'Cookie', icon: 'cookie' },
];

const CUSTOM_SECTIONS: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'basic', label: '基础设置', icon: 'settings' },
  { id: 'cookie', label: 'Cookie', icon: 'cookie' },
  { id: 'proxy', label: '代理设置', icon: 'globe' },
  { id: 'advanced', label: '批量与外观', icon: 'star' },
  { id: 'fingerprint', label: '指纹设置', icon: 'fingerprint' },
];

interface Props {
  onClose: () => void;
  onCreated: () => void;
  initialMode?: ProfileProvisioningMode;
}

export function CreateProfileDialog({ onClose, onCreated, initialMode = 'managed' }: Props) {
  const { profiles, proxies, groups } = useStore();
  const { nodes: clashNodes, loading: clashLoading } = useClashVergeNodes();
  const [mode, setMode] = useState<ProfileProvisioningMode>(initialMode);
  const [activeSection, setActiveSection] = useState<SectionId>('basic');
  const [managedSelection, setManagedSelection] = useState<ManagedDeviceSelection | null>(null);
  const [name, setName] = useState('');
  const [appearance, setAppearance] = useState<ProfileAppearance>({ ...DEFAULT_PROFILE_APPEARANCE });
  const [count, setCount] = useState(1);
  const [platformTag, setPlatformTag] = useState<string>('通用');
  const [policies, setPolicies] = useState<PlatformPolicy[]>([]);
  const [catalogVersion, setCatalogVersion] = useState('');
  const [siteId, setSiteId] = useState('');
  const [fpPlatform, setFpPlatform] = useState<FpPlatform>('host');
  const [proxyId, setProxyId] = useState(DEFAULT_PROFILE_PROXY_ID);
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<string[]>([]);
  const [backupProxyId, setBackupProxyId] = useState(DEFAULT_PROFILE_BACKUP_PROXY_ID);
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<string[]>([]);
  const [autoFailover, setAutoFailover] = useState(true);
  const [groupId, setGroupId] = useState('');
  const [tags, setTags] = useState('');
  const [startupUrls, setStartupUrls] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [allowMultiOpen, setAllowMultiOpen] = useState(true);
  const [accountUsername, setAccountUsername] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountTotpSecret, setAccountTotpSecret] = useState('');
  const [cookiesJson, setCookiesJson] = useState('');
  const [seed, setSeed] = useState<string>(() => crypto.randomUUID());
  const [preview, setPreview] = useState<FingerprintProfile | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
    basic: null,
    managed: null,
    cookie: null,
    proxy: null,
    advanced: null,
    fingerprint: null,
  });

  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, submitting);
  const selectedSite = policies.find((policy) => policy.tag === platformTag)?.sites.find((item) => item.id === siteId);
  const hasPrimaryProxy = proxyId !== '' && proxyId !== DIRECT_PROXY_ID;
  const isDirectPrimary = !hasPrimaryProxy;
  const geoProxyId = hasPrimaryProxy ? proxyId : undefined;
  const customUsed = profiles.filter((profile) => (profile.provisioningMode ?? 'custom') !== 'managed').length;
  const customRemaining = Math.max(0, FREE_CUSTOM_PROFILE_LIMIT - customUsed);
  const customQuotaExceeded = mode === 'custom' && customRemaining === 0;
  const sections = mode === 'managed' ? MANAGED_SECTIONS : CUSTOM_SECTIONS;

  const proxyInputStyle: React.CSSProperties = {
    width: '100%', padding: '8px 11px', border: '1px solid #d7dce6', borderRadius: 8, boxSizing: 'border-box',
  };

  useEffect(() => {
    window.shadowedge.api['platformPolicy:list'](undefined).then((catalog) => {
      setPolicies(catalog.policies);
      setCatalogVersion(catalog.version);
    }).catch(toastError);
  }, []);

  useEffect(() => {
    if (mode !== 'custom') return;
    let cancelled = false;
    setPreview(null);
    window.shadowedge.api['fingerprint:preview']({
      seed,
      proxyId: geoProxyId,
      proxyUpstreamIds,
      platform: fpPlatform,
      overrides: selectedSite && !geoProxyId
        ? { languages: [...selectedSite.languages], timezone: selectedSite.timezone }
        : undefined,
    })
      .then((fp) => { if (!cancelled) setPreview(fp); })
      .catch(toastError);
    return () => { cancelled = true; };
  }, [mode, seed, geoProxyId, proxyUpstreamIds, fpPlatform, selectedSite?.id]);

  const jumpToSection = (id: SectionId) => {
    setActiveSection(id);
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const submit = useCallback(async () => {
    if (submittingRef.current) return;
    if (!name.trim()) {
      useStore.getState().toast('warn', '请填写窗口名称');
      return;
    }

    if (mode === 'managed') {
      if (!managedSelection) {
        useStore.getState().toast('warn', '请先登录并选择要绑定或购买的托管设备');
        jumpToSection('managed');
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      try {
        let boundProxyId: string;
        let managedDevice: ManagedDeviceBinding;
        if (managedSelection.kind === 'existing') {
          boundProxyId = managedSelection.proxyId;
          managedDevice = {
            orderId: managedSelection.order.id,
            skuCode: managedSelection.order.skuCode,
            region: managedSelection.region,
            expiresAt: managedSelection.order.expiresAt,
            autoRenew: managedSelection.order.autoRenew,
          };
        } else {
          const order = await window.shadowedge.api['deviceMarket:purchase']({
            skuCode: managedSelection.sku.skuCode,
            months: managedSelection.months,
            quantity: 1,
            autoRenew: managedSelection.autoRenew,
          });
          boundProxyId = order.proxyIds[0] ?? DIRECT_PROXY_ID;
          managedDevice = {
            orderId: order.id,
            skuCode: order.skuCode,
            region: managedSelection.sku.name,
            expiresAt: order.expiresAt,
            autoRenew: order.autoRenew,
          };
        }
        const created = await window.shadowedge.api['profile:create']({
          name: name.trim(),
          appearance,
          platformTag: platformTag === '通用' ? undefined : platformTag,
          platformSiteId: selectedSite?.id,
          proxyId: boundProxyId,
          backupProxyId: '',
          groupId: groupId || undefined,
          tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
          startupUrls,
          notes: notes.trim() || undefined,
          allowMultiOpen,
          provisioningMode: 'managed',
          managedDevice,
          platform: 'host',
        });
        if (accountUsername.trim() || accountPassword || accountTotpSecret.trim()) {
          await saveProfilePlatformAccount({
            profileId: created.id,
            profileName: created.name,
            platformTag: created.platformTag,
            startupUrls: created.startupUrls,
            username: accountUsername,
            password: accountPassword,
            totpSecret: accountTotpSecret,
          });
        }
        if (cookiesJson.trim()) {
          await window.shadowedge.api['profile:importCookies']({
            profileId: created.id,
            cookiesJson: cookiesJson.trim(),
            mode: 'replace',
          });
        }
        useStore.getState().toast('info', `托管窗口「${name.trim()}」已开通并创建`);
        onCreated();
        return;
      } catch (error) {
        toastError(error);
        setSubmitting(false);
        submittingRef.current = false;
        return;
      }
    }

    if (customRemaining === 0) {
      useStore.getState().toast('warn', `免费版最多支持 ${FREE_CUSTOM_PROFILE_LIMIT} 个自定义环境，请购买托管设备或清理闲置环境`);
      return;
    }
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      useStore.getState().toast('warn', '创建数量必须是 1–50 的整数');
      return;
    }
    if (count > customRemaining) {
      useStore.getState().toast('warn', `当前仅剩余 ${customRemaining} 个免费自定义额度，请调小创建数量或改用托管设备`);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const base = {
        appearance,
        platformTag: platformTag === '通用' ? undefined : platformTag,
        platformSiteId: selectedSite?.id,
        proxyId: proxyId || DIRECT_PROXY_ID,
        proxyUpstreamIds,
        proxyUpstreamId: proxyUpstreamIds.at(-1),
        backupProxyId,
        backupProxyUpstreamIds,
        backupProxyUpstreamId: backupProxyUpstreamIds.at(-1),
        proxyFailover: { enabled: autoFailover },
        groupId: groupId || undefined,
        tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
        startupUrls,
        notes: notes.trim() || undefined,
        allowMultiOpen,
        provisioningMode: 'custom' as const,
        platform: fpPlatform,
        overrides: selectedSite && !geoProxyId
          ? { languages: [...selectedSite.languages], timezone: selectedSite.timezone }
          : undefined,
      };
      if (count === 1) {
        const created = await window.shadowedge.api['profile:create']({
          ...base,
          name: name.trim(),
          fingerprintSeed: seed,
        });
        if (accountUsername.trim() || accountPassword || accountTotpSecret.trim()) {
          await saveProfilePlatformAccount({
            profileId: created.id,
            profileName: created.name,
            platformTag: created.platformTag,
            startupUrls: created.startupUrls,
            username: accountUsername,
            password: accountPassword,
            totpSecret: accountTotpSecret,
          });
        }
        if (cookiesJson.trim()) {
          await window.shadowedge.api['profile:importCookies']({
            profileId: created.id,
            cookiesJson: cookiesJson.trim(),
            mode: 'replace',
          });
        }
        useStore.getState().toast('info', `窗口「${name.trim()}」已创建`);
      } else {
        const results = await window.shadowedge.api['profile:createMany']({
          items: Array.from({ length: count }, (_, index) => ({
            ...base,
            name: `${name.trim()}-${String(index + 1).padStart(2, '0')}`,
            fingerprintSeed: index === 0 ? seed : `${seed}:${index + 1}`,
          })),
        });
        const succeeded = results.filter((result) => result.ok).length;
        const failed = results.length - succeeded;
        if (succeeded === 0) {
          const firstError = results.find((result) => !result.ok);
          useStore.getState().toast(
            'error',
            `批量创建失败：${firstError && !firstError.ok ? firstError.error.message : '未知错误'}`,
          );
          setSubmitting(false);
          submittingRef.current = false;
          return;
        }
        useStore.getState().toast(
          failed > 0 ? 'warn' : 'info',
          `批量创建完成：成功 ${succeeded} 个${failed > 0 ? `，失败 ${failed} 个` : ''}`,
        );
      }
      onCreated();
    } catch (error) {
      toastError(error);
      setSubmitting(false);
      submittingRef.current = false;
    }
  }, [
    mode, managedSelection, customRemaining, name, appearance, count, platformTag, fpPlatform,
    proxyId, backupProxyId, backupProxyUpstreamIds, proxyUpstreamIds, autoFailover, groupId, tags,
    startupUrls, notes, allowMultiOpen, seed, selectedSite, geoProxyId, accountUsername,
    accountPassword, accountTotpSecret, cookiesJson, onCreated,
  ]);

  return (
    <div className="dialog-backdrop" onClick={() => { if (!submitting) onClose(); }}>
      <form
        ref={dialogRef}
        className="dialog-panel bit-editor-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="新建环境"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="bit-editor-header">
          <div className="bit-editor-title-group">
            <h3>新建窗口</h3>
            <span className="bit-quota-pill" data-exhausted={customRemaining === 0}>
              免费自定义额度：{customUsed} / {FREE_CUSTOM_PROFILE_LIMIT}
            </span>
          </div>
          <button type="button" className="icon-button" aria-label="关闭新建窗口" disabled={submitting} onClick={onClose}>✕</button>
        </div>

        <div className="bit-editor-shell">
          <nav className="bit-editor-nav" aria-label="新建窗口分区">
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

          <div className="bit-editor-body">
            {/* 双模式选择卡片：默认推荐托管设备 */}
            <div className="mode-switcher-grid" role="radiogroup" aria-label="环境创建模式">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'managed'}
                className={`mode-switcher-card${mode === 'managed' ? ' active' : ''}`}
                disabled={submitting}
                onClick={() => { setMode('managed'); setActiveSection('basic'); }}
              >
                <div className="mode-switcher-head">
                  <strong>购买 / 分配托管设备</strong>
                  <span className="mode-badge recommended">官方推荐</span>
                </div>
                <p>免配代理与指纹，系统分配独享纯净 IP 并自动锁定地区指纹，不占免费自定义额度。</p>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={mode === 'custom'}
                className={`mode-switcher-card${mode === 'custom' ? ' active' : ''}`}
                disabled={submitting}
                onClick={() => { setMode('custom'); setActiveSection('basic'); }}
              >
                <div className="mode-switcher-head">
                  <strong>自定义环境（自带代理）</strong>
                  <span className={`mode-badge${customRemaining === 0 ? ' exhausted' : ''}`}>
                    免费 {customUsed}/{FREE_CUSTOM_PROFILE_LIMIT}
                  </span>
                </div>
                <p>自由配置自有代理、双跳链路与精简指纹，支持一键随机生成独立指纹。</p>
              </button>
            </div>

            {customQuotaExceeded && (
              <div className="mode-quota-alert" role="alert">
                <div>
                  <strong>已达到免费版 20 个自定义环境上限</strong>
                  <p>托管设备不占用自定义额度，可立即开通专属纯净 IP 环境，或先清理闲置自定义环境。</p>
                </div>
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => { setMode('managed'); setActiveSection('managed'); }}
                >
                  切到托管设备
                </button>
              </div>
            )}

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
                        aria-label="环境名称"
                        required
                        maxLength={100}
                        autoFocus
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="例如：美区亚马逊-01"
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
                      aria-label="环境标签"
                      value={tags}
                      onChange={(event) => setTags(event.target.value)}
                      placeholder="重点, 美区, 已验证"
                    />
                  </label>

                  <label className="bit-field">
                    <span>选择分组</span>
                    <select aria-label="环境分组" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                      <option value="">未分组</option>
                      {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                    </select>
                  </label>

                  <label className="bit-field">
                    <span>平台</span>
                    <select
                      aria-label="业务平台"
                      value={platformTag}
                      onChange={(event) => {
                        const tag = event.target.value;
                        const first = policies.find((policy) => policy.tag === tag)?.sites[0];
                        setPlatformTag(tag);
                        setSiteId(first?.id ?? '');
                        if (first) setStartupUrls([first.url]);
                      }}
                    >
                      <option value="通用">通用</option>
                      {policies.map((policy) => <option key={policy.tag} value={policy.tag}>{policy.label}</option>)}
                      <option value="facebook">facebook</option>
                      <option value="google">google</option>
                    </select>
                  </label>

                  {selectedSite && (
                    <label className="bit-field full-span">
                      <span>平台站点{catalogVersion ? `（策略目录：${catalogVersion}）` : ''}</span>
                      <select
                        aria-label="平台站点"
                        value={siteId}
                        onChange={(event) => {
                          setSiteId(event.target.value);
                          const next = policies.flatMap((policy) => policy.sites).find((item) => item.id === event.target.value);
                          if (next) setStartupUrls([next.url]);
                        }}
                      >
                        {policies.find((policy) => policy.tag === platformTag)?.sites.map((item) => (
                          <option key={item.id} value={item.id}>{item.label} · {item.countryCodes.join('/')}</option>
                        ))}
                      </select>
                    </label>
                  )}

                  <label className="bit-field">
                    <span>用户名</span>
                    <input
                      aria-label="平台登录用户名"
                      value={accountUsername}
                      disabled={mode === 'custom' && count > 1}
                      onChange={(event) => setAccountUsername(event.target.value)}
                      placeholder={mode === 'custom' && count > 1 ? '批量创建时暂不绑定单个账号' : '设置平台登录用户名'}
                    />
                  </label>

                  <label className="bit-field">
                    <span>密码</span>
                    <input
                      aria-label="平台登录密码"
                      type="password"
                      autoComplete="new-password"
                      value={accountPassword}
                      disabled={mode === 'custom' && count > 1}
                      onChange={(event) => setAccountPassword(event.target.value)}
                      placeholder="设置平台登录密码"
                    />
                  </label>

                  <label className="bit-field">
                    <span>2FA秘钥</span>
                    <input
                      aria-label="2FA 秘钥"
                      value={accountTotpSecret}
                      disabled={mode === 'custom' && count > 1}
                      onChange={(event) => setAccountTotpSecret(event.target.value)}
                      placeholder="请输入秘钥或 otpauth:// 链接"
                    />
                  </label>

                  <div className="bit-field">
                    <span>多开设置</span>
                    <div className="bit-radio-row" role="radiogroup" aria-label="多开设置">
                      <label className="bit-radio-option">
                        <input
                          type="radio"
                          name="create-allow-multi-open"
                          checked={allowMultiOpen}
                          onChange={() => setAllowMultiOpen(true)}
                        />
                        <span>允许</span>
                      </label>
                      <label className="bit-radio-option">
                        <input
                          type="radio"
                          name="create-allow-multi-open"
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
                    aria-label="环境备注"
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="请填写浏览器窗口备注"
                  />
                </label>

                <div className="bit-field full">
                  <span>打开指定网址</span>
                  <StartupUrlsEditor urls={startupUrls} onChange={setStartupUrls} disabled={submitting} />
                </div>
              </div>
            </section>

            {/* 托管模式：设备选择与自动分配 */}
            {mode === 'managed' && (
              <section
                ref={(node) => { sectionRefs.current.managed = node; }}
                className="bit-section"
                aria-label="托管设备分配"
              >
                <h4 className="bit-section-title">托管设备（独享 IP + 自动指纹）</h4>
                <div className="bit-section-card">
                  <ManagedDevicePicker
                    platformTag={platformTag}
                    customRemaining={customRemaining}
                    selection={managedSelection}
                    onChange={setManagedSelection}
                    onSwitchToCustom={() => { setMode('custom'); setActiveSection('basic'); }}
                    disabled={submitting}
                  />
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
                  disabled={submitting || (mode === 'custom' && count > 1)}
                  profileName={name || 'new-profile'}
                />
                {mode === 'custom' && count > 1 && (
                  <p className="bit-field-hint">批量创建多个窗口时不会复用同一份 Cookie，避免平台关联。</p>
                )}
              </div>
            </section>

            {/* 自定义模式专属：代理、批量/外观、精简指纹 */}
            {mode === 'custom' && (
              <>
                <section
                  ref={(node) => { sectionRefs.current.proxy = node; }}
                  className="bit-section"
                  aria-label="代理设置"
                >
                  <h4 className="bit-section-title">代理设置</h4>
                  <div className="bit-section-card">
                    <div className="bit-field full">
                      <span>主代理（默认宿主机直连）</span>
                      <ProxySelect
                        ariaLabel="主代理"
                        checkUpstreamIds={proxyUpstreamIds}
                        style={proxyInputStyle}
                        value={proxyId}
                        directValue={DIRECT_PROXY_ID}
                        proxies={proxies}
                        clashNodes={clashNodes}
                        clashLoading={clashLoading}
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
                    {hasPrimaryProxy && (
                      <p className="bit-field-hint info">
                        {proxyId === LOCAL_BACKUP_PROXY_ID
                          ? '默认线路：自动发现本机 HTTP/SOCKS 系统代理；未发现时尝试 127.0.0.1:7897。'
                          : '已选择代理：指纹的时区 / 语言 / 地理坐标将自动跟随出口。'}
                      </p>
                    )}
                    {isDirectPrimary && (
                      <p className="bit-field-hint info">
                        优先使用宿主机直连；配置本机备用后，仅在直连失败时切换到系统代理。
                      </p>
                    )}
                    {hasPrimaryProxy && (
                      <div className="bit-field full">
                        <span>主代理前置链（可选）</span>
                        <ProxyChainEditor
                          ariaPrefix="主代理前置"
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
                      <span>备用代理（主代理无法连接时自动使用）</span>
                      <ProxySelect
                        ariaLabel="备用代理"
                        checkUpstreamIds={backupProxyUpstreamIds}
                        style={proxyInputStyle}
                        value={backupProxyId}
                        proxies={proxies}
                        clashNodes={clashNodes}
                        clashLoading={clashLoading}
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
                          <span>备用代理前置链（可选）</span>
                          <ProxyChainEditor
                            ariaPrefix="备用代理前置"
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
                          <span>自动故障切换</span>
                        </label>
                      </>
                    )}
                  </div>
                </section>

                <section
                  ref={(node) => { sectionRefs.current.advanced = node; }}
                  className="bit-section"
                  aria-label="批量与外观"
                >
                  <h4 className="bit-section-title">批量与外观</h4>
                  <div className="bit-section-card">
                    <label className="bit-field">
                      <span>创建数量（1–{Math.max(1, customRemaining)}）</span>
                      <input
                        aria-label="创建数量"
                        type="number"
                        min={1}
                        max={Math.max(1, customRemaining)}
                        step={1}
                        value={count}
                        onChange={(event) => setCount(event.target.valueAsNumber)}
                      />
                    </label>
                    {count > 1 && (
                      <p className="bit-field-hint">将按「名称-01、名称-02…」命名，并为每个环境派生独立指纹。</p>
                    )}
                    <ProfileAppearanceEditor value={appearance} fallbackName={name.trim()} onChange={setAppearance} />
                  </div>
                </section>

                <section
                  ref={(node) => { sectionRefs.current.fingerprint = node; }}
                  className="bit-section"
                  aria-label="指纹设置"
                >
                  <h4 className="bit-section-title">指纹设置（系统强一致生成）</h4>
                  <div className="bit-section-card">
                    <div className="bit-grid-2">
                      <label className="bit-field">
                        <span>画像系统</span>
                        <select value={fpPlatform} onChange={(event) => setFpPlatform(event.target.value as FpPlatform)}>
                          {FP_PLATFORMS.map((platform) => <option key={platform.value} value={platform.value}>{platform.label}</option>)}
                        </select>
                      </label>
                      <div className="bit-field">
                        <span>指纹身份</span>
                        <button
                          type="button"
                          className="button small bit-regen-fp-btn"
                          onClick={() => {
                            setSeed(crypto.randomUUID());
                            useStore.getState().toast('info', '已一键生成全新一致指纹');
                          }}
                        >
                          <Icon name="refresh" size={13} />
                          <span>一键生成新指纹</span>
                        </button>
                      </div>
                    </div>

                    {!preview ? (
                      <div className="bit-fp-preview muted">指纹预览加载中…</div>
                    ) : (
                      <div className="bit-fp-preview">
                        <strong>当前指纹预览（底层参数自动保持一致）</strong>
                        <div>UA：{preview.userAgent}</div>
                        <div>平台：{preview.platform} · 屏幕 {preview.screen.width}×{preview.screen.height}@{preview.screen.pixelRatio}x</div>
                        <div>时区：{preview.timezone} · 语言：{preview.languages.join(', ')}</div>
                        <div>CPU {preview.hardware.hardwareConcurrency} 核 · 内存 {preview.hardware.deviceMemoryGb}GB</div>
                        <div>WebGL：{preview.webgl.vendor} / {preview.webgl.renderer}</div>
                        {preview.geolocation && <div>地理：{preview.geolocation.latitude}, {preview.geolocation.longitude}</div>}
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}
          </div>
        </div>

        <div className="bit-editor-footer">
          <button type="button" className="button" disabled={submitting} onClick={onClose}>取消</button>
          <button
            type="submit"
            className="button primary"
            disabled={submitting || !name.trim() || customQuotaExceeded || (mode === 'managed' && !managedSelection)}
          >
            {submitting
              ? '创建中…'
              : mode === 'managed'
                ? (managedSelection?.kind === 'existing' ? '绑定设备并创建窗口' : '开通托管设备并创建')
                : '创建环境'}
          </button>
        </div>
      </form>
    </div>
  );
}
