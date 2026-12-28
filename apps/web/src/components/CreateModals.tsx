import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FREE_CUSTOM_PROFILE_LIMIT, type ProfileProvisioningMode } from '@shadowedge/core/profile-provisioning';
import type { Platform, ProxyProtocol, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { buildInitialFingerprint } from '../lib/fingerprint-helper.js';
import { getLocalBridge } from '../lib/bridge.js';
import {
  PLATFORM_CATALOG,
  formatPlatformSiteLabel,
  resolvePlatformSite,
} from '../lib/platform-catalog.js';
import { classifyProxyCategory } from '../lib/proxy-groups.js';
import { DualLayerChainEditor } from './RouteTopology.js';
import type { CustomDeviceDraftPreset } from './PurchaseDeviceModal.js';
import {
  WebCookieSection,
  WebStartupUrlsEditor,
  saveAllowMultiOpen,
  saveStoredCookieDraft,
  saveWebProfileAccount,
} from './ProfileBitEditors.js';

export function CreateProfileModal({
  onClose,
  initialPreset,
  onSwitchToPurchase,
  initialMode: _initialMode,
}: {
  onClose: () => void;
  initialPreset?: CustomDeviceDraftPreset;
  onSwitchToPurchase?: () => void;
  initialMode?: ProfileProvisioningMode;
}) {
  const { profiles, proxies, groups, pushToast, refreshCloudData } = useConsoleStore();
  const customUsed = profiles.filter((p) => {
    if (p.deletedAt) return false;
    const px = proxies.find((item) => item.id === p.proxyId);
    return px?.source !== 'managed';
  }).length;
  const customRemaining = Math.max(0, FREE_CUSTOM_PROFILE_LIMIT - customUsed);

  const initialResolved = resolvePlatformSite(initialPreset?.platformTag ?? 'tiktok');
  const [platformTag, setPlatformTag] = useState(initialResolved.platform.id);
  const [siteId, setSiteId] = useState(initialResolved.site.id);
  const [platformPickerOpen, setPlatformPickerOpen] = useState(false);
  const [hoveredPlatformId, setHoveredPlatformId] = useState(initialResolved.platform.id);
  const platformPickerRef = useRef<HTMLDivElement | null>(null);

  const [name, setName] = useState(initialPreset?.name ?? '');
  const [tagsText, setTagsText] = useState('');
  const [groupId, setGroupId] = useState('');
  const [accountUsername, setAccountUsername] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showTotpInput, setShowTotpInput] = useState(false);
  const [accountTotpSecret, setAccountTotpSecret] = useState('');
  const [allowMultiOpen, setAllowMultiOpen] = useState(true);
  const [startupUrls, setStartupUrls] = useState<string[]>(
    initialResolved.site.loginUrl ? [initialResolved.site.loginUrl] : [],
  );
  const [cookiesJson, setCookiesJson] = useState('');
  const [proxyId, setProxyId] = useState('');
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<Uuid[]>([]);
  const [backupProxyId, setBackupProxyId] = useState('');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<Uuid[]>([]);
  const [failoverEnabled, setFailoverEnabled] = useState(true);
  const [osPlatform, setOsPlatform] = useState<Platform>('macos');
  const [timezoneMode, setTimezoneMode] = useState<'auto' | 'custom'>('auto');
  const [timezone, setTimezone] = useState(initialPreset?.timezone ?? initialResolved.site.timezone);
  const [languageMode, setLanguageMode] = useState<'auto' | 'custom'>('auto');
  const [languages, setLanguages] = useState<string[]>(initialResolved.site.languages);
  const [customLanguagesText, setCustomLanguagesText] = useState(initialResolved.site.languages.join(', '));
  const [webrtcMode, setWebrtcMode] = useState<'disable' | 'real'>('disable');
  const [webglNoise, setWebglNoise] = useState<'noise' | 'off'>('noise');
  const [canvasNoise, setCanvasNoise] = useState<'noise' | 'off'>('noise');
  const [audioNoise, setAudioNoise] = useState<'noise' | 'off'>('noise');
  const [clientRectsNoise, setClientRectsNoise] = useState<'noise' | 'off'>('noise');
  const [hardwareConcurrency, setHardwareConcurrency] = useState<number>(8);
  const [deviceMemoryGb, setDeviceMemoryGb] = useState<number>(8);
  const [seed, setSeed] = useState<string>(() => crypto.randomUUID());
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [basicOpen, setBasicOpen] = useState(true);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [dualChainOpen, setDualChainOpen] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [activeAnchor, setActiveAnchor] = useState<'basic' | 'security' | 'env' | 'advanced'>('basic');

  const sectionRefs = useRef<Record<'basic' | 'security' | 'env' | 'advanced', HTMLElement | null>>({
    basic: null,
    security: null,
    env: null,
    advanced: null,
  });

  const jumpToSection = (id: 'basic' | 'security' | 'env' | 'advanced') => {
    setActiveAnchor(id);
    if (id === 'basic') setBasicOpen(true);
    if (id === 'security') setSecurityOpen(true);
    if (id === 'env') setEnvOpen(true);
    if (id === 'advanced') setAdvancedOpen(true);
    requestAnimationFrame(() => {
      sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  useEffect(() => {
    if (!platformPickerOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (platformPickerRef.current && !platformPickerRef.current.contains(event.target as Node)) {
        setPlatformPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [platformPickerOpen]);

  const handleSelectPlatformSite = (nextPlatformId: string, nextSiteId: string) => {
    const { platform, site } = resolvePlatformSite(nextPlatformId, nextSiteId);
    setPlatformTag(platform.id);
    setSiteId(site.id);
    setTimezone(site.timezone);
    setLanguages(site.languages);
    if (site.loginUrl) {
      setStartupUrls((prev) => (prev.length === 0 || prev.length === 1 ? [site.loginUrl!] : prev));
    }
    setPlatformPickerOpen(false);
  };

  const selectedProxy = proxies.find((item) => item.id === proxyId);
  const usesManagedDevice = selectedProxy?.source === 'managed';
  const quotaBlocked = !usesManagedDevice && customRemaining === 0;

  const effectiveLanguages =
    languageMode === 'custom'
      ? customLanguagesText.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      : languages;

  const buildCurrentFingerprint = () =>
    buildInitialFingerprint({
      seed,
      platform: osPlatform,
      timezone,
      languages: effectiveLanguages.length > 0 ? effectiveLanguages : ['en-US', 'en'],
      webrtcMode,
      webglNoise,
      canvasNoise,
      audioNoise,
      clientRectsNoise,
      hardwareConcurrency,
      deviceMemoryGb,
    });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (quotaBlocked) {
      pushToast('warn', `免费版最多支持 ${FREE_CUSTOM_PROFILE_LIMIT} 个自定义店铺，请绑定平台托管设备（不占额度）或清理闲置店铺`);
      return;
    }
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const fingerprint = buildCurrentFingerprint();
      const tags = tagsText.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
      const { site } = resolvePlatformSite(platformTag, siteId);
      if (site.label && !tags.includes(site.label) && site.id !== 'global') {
        tags.unshift(site.label);
      }
      const created = await cloudApi.createProfile({
        name: name.trim(),
        platformTag: platformTag || undefined,
        groupId: groupId || undefined,
        tags,
        proxyId: proxyId || undefined,
        proxyUpstreamIds: proxyId ? proxyUpstreamIds : [],
        backupProxyId: backupProxyId || undefined,
        backupProxyUpstreamIds: backupProxyId ? backupProxyUpstreamIds : [],
        proxyFailover: { enabled: failoverEnabled },
        fingerprint,
        startupUrls,
        notes: notes.trim() || undefined,
      });

      if (accountUsername.trim() || accountPassword || accountTotpSecret.trim()) {
        await saveWebProfileAccount({
          profileId: created.id,
          profileName: created.name,
          platformTag: created.platformTag,
          startupUrls: created.startupUrls,
          username: accountUsername,
          password: accountPassword,
          totpSecret: accountTotpSecret,
        });
      }
      saveAllowMultiOpen(created.id, allowMultiOpen);
      if (cookiesJson.trim()) saveStoredCookieDraft(created.id, cookiesJson);

      pushToast('ok', `已添加店铺「${name.trim()}」`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const previewFp = buildCurrentFingerprint();

  const renderSegmented = <T extends string>(
    value: T,
    options: ReadonlyArray<{ value: T; label: string }>,
    onChange: (next: T) => void,
  ) => (
    <div
      style={{
        display: 'inline-flex',
        borderRadius: 7,
        border: '1px solid var(--border-subtle)',
        overflow: 'hidden',
        background: 'var(--bg-surface)',
      }}
    >
      {options.map((opt, idx) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            style={{
              padding: '6px 14px',
              border: 0,
              borderLeft: idx > 0 ? '1px solid var(--border-subtle)' : 0,
              background: active ? 'var(--cyan)' : 'transparent',
              color: active ? '#fff' : 'var(--ink-2)',
              fontSize: 12.5,
              fontWeight: active ? 600 : 500,
              cursor: 'pointer',
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );

  const hoveredPlatform =
    PLATFORM_CATALOG.find((p) => p.id === hoveredPlatformId) ?? PLATFORM_CATALOG[0]!;

  const sectionHeaderStyle = {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    borderRadius: 9,
    border: '1px solid var(--border-subtle)',
    background: 'var(--bg-surface-soft)',
    color: 'var(--ink-1)',
    fontSize: 13.5,
    fontWeight: 700,
    cursor: 'pointer',
  } as const;

  const rowStyle = {
    display: 'grid',
    gridTemplateColumns: '112px minmax(0, 1fr)',
    alignItems: 'center',
    gap: 14,
  } as const;

  const labelStyle = {
    textAlign: 'right' as const,
    fontSize: 13,
    color: 'var(--ink-2)',
    fontWeight: 500,
  };

  const purchasedProxies = proxies.filter((px) => classifyProxyCategory(px) === 'purchased');
  const byoProxies = proxies.filter((px) => classifyProxyCategory(px) === 'byo');
  const importedProxies = proxies.filter((px) => classifyProxyCategory(px) === 'imported');

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="添加店铺" onClick={onClose}>
      <form
        className="glass-panel web-bit-modal"
        style={{ maxWidth: 880, width: '94vw' }}
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="web-bit-header">
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 750 }}>添加店铺</h3>
            <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
              添加店铺并绑定设备，即可安全打开店铺、支付平台、邮箱等账号
            </span>
            <span className={`badge mono ${quotaBlocked ? 'badge-danger' : 'badge-muted'}`}>
              免费额度：{customUsed}/{FREE_CUSTOM_PROFILE_LIMIT}
            </span>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 132px', maxHeight: '74vh', overflow: 'hidden' }}>
          <div className="web-bit-body" style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          {quotaBlocked && (
            <div className="web-quota-alert">
              <div>
                <strong>已达到免费版 {FREE_CUSTOM_PROFILE_LIMIT} 个自定义店铺上限</strong>
                <p>绑定平台托管设备不占免费额度，可立即购买或先清理闲置店铺。</p>
              </div>
              {onSwitchToPurchase && (
                <button
                  type="button"
                  className="btn btn-sm btn-cta"
                  onClick={() => {
                    onClose();
                    onSwitchToPurchase();
                  }}
                >
                  购买托管设备
                </button>
              )}
            </div>
          )}

          {/* 分区 1：基础信息 */}
          <section ref={(n) => { sectionRefs.current.basic = n; }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <button
              type="button"
              style={sectionHeaderStyle}
              onClick={() => {
                setActiveAnchor('basic');
                setBasicOpen((v) => !v);
              }}
            >
              <span>基础信息</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{basicOpen ? '⌃' : '⌄'}</span>
            </button>

            {basicOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 6px' }}>
                {/* 所属平台（两列级联：平台 + 站点） */}
                <div style={rowStyle}>
                  <span style={labelStyle}>
                    <span style={{ color: 'var(--danger)', marginRight: 3 }}>*</span>所属平台
                  </span>
                  <div ref={platformPickerRef} style={{ position: 'relative' }}>
                    <button
                      type="button"
                      className="input-field"
                      style={{
                        width: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        cursor: 'pointer',
                        textAlign: 'left',
                      }}
                      onClick={() => {
                        setHoveredPlatformId(platformTag);
                        setPlatformPickerOpen((v) => !v);
                      }}
                    >
                      <span>{formatPlatformSiteLabel(platformTag, siteId)}</span>
                      <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{platformPickerOpen ? '▲' : '▼'}</span>
                    </button>

                    {platformPickerOpen && (
                      <div
                        style={{
                          position: 'absolute',
                          top: 'calc(100% + 4px)',
                          left: 0,
                          zIndex: 40,
                          display: 'grid',
                          gridTemplateColumns: '160px 190px',
                          borderRadius: 10,
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                          boxShadow: '0 14px 36px rgba(15, 23, 42, 0.16)',
                          overflow: 'hidden',
                        }}
                      >
                        <div style={{ borderRight: '1px solid var(--border-subtle)', maxHeight: 260, overflowY: 'auto', padding: 4 }}>
                          {PLATFORM_CATALOG.map((p) => {
                            const active = hoveredPlatform.id === p.id;
                            return (
                              <button
                                key={p.id}
                                type="button"
                                onMouseEnter={() => setHoveredPlatformId(p.id)}
                                onClick={() => setHoveredPlatformId(p.id)}
                                style={{
                                  width: '100%',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  padding: '8px 10px',
                                  border: 0,
                                  borderRadius: 7,
                                  background: active ? 'var(--cyan-soft)' : 'transparent',
                                  color: active ? 'var(--cyan)' : 'var(--ink-1)',
                                  fontWeight: active ? 600 : 500,
                                  fontSize: 13,
                                  cursor: 'pointer',
                                  textAlign: 'left',
                                }}
                              >
                                <span>{p.label}</span>
                                <span style={{ fontSize: 11, opacity: 0.7 }}>›</span>
                              </button>
                            );
                          })}
                        </div>
                        <div style={{ maxHeight: 260, overflowY: 'auto', padding: 4 }}>
                          {hoveredPlatform.sites.map((s) => {
                            const selected = platformTag === hoveredPlatform.id && siteId === s.id;
                            return (
                              <button
                                key={s.id}
                                type="button"
                                onClick={() => handleSelectPlatformSite(hoveredPlatform.id, s.id)}
                                style={{
                                  width: '100%',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  padding: '8px 10px',
                                  border: 0,
                                  borderRadius: 7,
                                  background: selected ? 'var(--cyan-soft)' : 'transparent',
                                  color: selected ? 'var(--cyan)' : 'var(--ink-1)',
                                  fontWeight: selected ? 600 : 400,
                                  fontSize: 13,
                                  cursor: 'pointer',
                                  textAlign: 'left',
                                }}
                              >
                                <span>{s.label}</span>
                                {selected && <span>✓</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* 店铺名称 */}
                <div style={rowStyle}>
                  <span style={labelStyle}>
                    <span style={{ color: 'var(--danger)', marginRight: 3 }}>*</span>店铺名称
                  </span>
                  <div className="web-input-counter-wrap">
                    <input
                      className="input-field"
                      value={name}
                      maxLength={64}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="请输入店铺备注名称，便于区分不同店铺"
                      required
                    />
                    {name && <button type="button" className="web-inline-clear counter" onClick={() => setName('')}>✕</button>}
                    <span className="web-input-count">{name.length}/64</span>
                  </div>
                </div>

                {/* 登录账号 */}
                <div style={rowStyle}>
                  <span style={labelStyle}>登录账号</span>
                  <input
                    className="input-field"
                    value={accountUsername}
                    onChange={(e) => setAccountUsername(e.target.value)}
                    placeholder="请输入平台登录账号（选填）"
                  />
                </div>

                {/* 登录密码 */}
                <div style={rowStyle}>
                  <span style={labelStyle}>登录密码</span>
                  <div style={{ position: 'relative' }}>
                    <input
                      className="input-field"
                      style={{ paddingRight: 44 }}
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={accountPassword}
                      onChange={(e) => setAccountPassword(e.target.value)}
                      placeholder="请输入平台登录密码（选填，信封加密保存）"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      style={{
                        position: 'absolute',
                        right: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        border: 0,
                        background: 'transparent',
                        cursor: 'pointer',
                        fontSize: 12,
                        color: 'var(--ink-3)',
                      }}
                    >
                      {showPassword ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>

                {/* 绑定设备（直接集成在基础信息中） */}
                <div style={{ ...rowStyle, alignItems: 'start' }}>
                  <span style={{ ...labelStyle, paddingTop: 8 }}>绑定设备</span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <select
                        className="input-field"
                        style={{ flex: 1 }}
                        value={proxyId}
                        onChange={(e) => setProxyId(e.target.value)}
                        aria-label="绑定设备"
                      >
                        <option value="">选择绑定设备后，自动创建独立的浏览器环境（可稍后绑定）</option>
                        {purchasedProxies.length > 0 && (
                          <optgroup label={`购买的托管设备 (${purchasedProxies.length})`}>
                            {purchasedProxies.map((px) => (
                              <option key={px.id} value={px.id}>
                                {px.label}{px.lastHealth?.exitIp ? ` · ${px.lastHealth.exitIp}` : ''}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {byoProxies.length > 0 && (
                          <optgroup label={`自有的代理设备 (${byoProxies.length})`}>
                            {byoProxies.map((px) => (
                              <option key={px.id} value={px.id}>
                                {px.label} ({px.host}:{px.port})
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {importedProxies.length > 0 && (
                          <optgroup label={`导入的 Clash 设备 (${importedProxies.length})`}>
                            {importedProxies.map((px) => (
                              <option key={px.id} value={px.id}>
                                {px.label}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                      {onSwitchToPurchase && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ whiteSpace: 'nowrap' }}
                          onClick={() => {
                            onClose();
                            onSwitchToPurchase();
                          }}
                        >
                          ＋ 购买设备
                        </button>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: 'var(--ink-3)' }}>
                      <span>如需配置前置中转或 L2 容灾备链，可展开双链设置。</span>
                      <button
                        type="button"
                        onClick={() => setDualChainOpen((v) => !v)}
                        style={{ border: 0, background: 'transparent', padding: 0, color: 'var(--cyan)', cursor: 'pointer', fontWeight: 600, fontSize: 12 }}
                      >
                        {dualChainOpen ? '收起双链配置' : '配置前置/备链 ▾'}
                      </button>
                    </div>
                    {dualChainOpen && (
                      <div className="web-bit-card" style={{ marginTop: 2 }}>
                        <DualLayerChainEditor
                          proxies={proxies}
                          proxyId={proxyId}
                          proxyUpstreamIds={proxyUpstreamIds}
                          backupProxyId={backupProxyId}
                          backupProxyUpstreamIds={backupProxyUpstreamIds}
                          failoverEnabled={failoverEnabled}
                          onChangeProxyId={setProxyId}
                          onChangeProxyUpstreamIds={setProxyUpstreamIds}
                          onChangeBackupProxyId={setBackupProxyId}
                          onChangeBackupProxyUpstreamIds={setBackupProxyUpstreamIds}
                          onChangeFailoverEnabled={setFailoverEnabled}
                        />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 分区 2：安全设置 */}
          <section ref={(n) => { sectionRefs.current.security = n; }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button
              type="button"
              style={sectionHeaderStyle}
              onClick={() => {
                setActiveAnchor('security');
                setSecurityOpen((v) => !v);
              }}
            >
              <span>安全设置</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{securityOpen ? '⌃' : '⌄'}</span>
            </button>

            {securityOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 6px' }}>
                <div style={rowStyle}>
                  <span style={labelStyle}>二步验证</span>
                  {!showTotpInput && !accountTotpSecret ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13 }}>
                      <span style={{ color: 'var(--ink-3)' }}>未配置</span>
                      <button
                        type="button"
                        onClick={() => setShowTotpInput(true)}
                        style={{ border: 0, background: 'transparent', padding: 0, color: 'var(--cyan)', cursor: 'pointer', fontWeight: 600, fontSize: 13 }}
                      >
                        去配置
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        className="input-field"
                        value={accountTotpSecret}
                        onChange={(e) => setAccountTotpSecret(e.target.value)}
                        placeholder="请输入 2FA 秘钥或 otpauth:// 链接"
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setAccountTotpSecret('');
                          setShowTotpInput(false);
                        }}
                      >
                        清除
                      </button>
                    </div>
                  )}
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>访问人数限制</span>
                  <div className="web-radio-row" style={{ gap: 18 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                      <input type="radio" name="web-create-multi" checked={allowMultiOpen} onChange={() => setAllowMultiOpen(true)} />
                      不限制（允许多开）
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                      <input type="radio" name="web-create-multi" checked={!allowMultiOpen} onChange={() => setAllowMultiOpen(false)} />
                      1人（独占租约，防多端双开）
                    </label>
                  </div>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>店铺标签</span>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: 8 }}>
                    <input
                      className="input-field"
                      value={tagsText}
                      onChange={(e) => setTagsText(e.target.value)}
                      placeholder="输入标签，多个用逗号分隔（如：重点, 主店）"
                    />
                    <select className="input-field" value={groupId} onChange={(e) => setGroupId(e.target.value)} aria-label="选择分组">
                      <option value="">未分组</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>{g.name}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 分区 3：浏览器环境配置 */}
          <section ref={(n) => { sectionRefs.current.env = n; }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button
              type="button"
              style={sectionHeaderStyle}
              onClick={() => {
                setActiveAnchor('env');
                setEnvOpen((v) => !v);
              }}
            >
              <span>浏览器环境配置</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{envOpen ? '⌃' : '⌄'}</span>
            </button>

            {envOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 6px' }}>
                <div style={rowStyle}>
                  <span style={labelStyle}>Cookie 同步方式</span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="input-field" style={{ background: 'var(--bg-surface-soft)', color: 'var(--ink-2)' }}>
                      按店铺同步（AES-256-GCM 云端加密）
                    </div>
                    <WebCookieSection value={cookiesJson} onChange={setCookiesJson} disabled={submitting} profileName={name || 'new-store'} />
                  </div>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>内核版本</span>
                  <div className="input-field" style={{ background: 'var(--bg-surface-soft)', color: 'var(--ink-2)' }}>
                    智能版本（内置反检测 Chromium 156）
                  </div>
                </div>

                <div style={{ ...rowStyle, alignItems: 'start' }}>
                  <span style={{ ...labelStyle, paddingTop: 6 }}>UA</span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                      {renderSegmented(
                        osPlatform,
                        [
                          { value: 'windows', label: 'Windows' },
                          { value: 'macos', label: 'Mac OS' },
                        ],
                        setOsPlatform,
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setSeed(crypto.randomUUID());
                          pushToast('ok', '已一键生成全新一致指纹');
                        }}
                      >
                        ↻ 重新生成指纹 ({seed.slice(0, 8)})
                      </button>
                    </div>
                    <div
                      className="mono"
                      style={{
                        padding: '10px 12px',
                        borderRadius: 8,
                        background: 'var(--bg-surface-soft)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: 12,
                        color: 'var(--ink-2)',
                        lineHeight: 1.5,
                        wordBreak: 'break-all',
                      }}
                    >
                      {previewFp.userAgent}
                    </div>
                  </div>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>语言</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    {renderSegmented(
                      languageMode,
                      [
                        { value: 'auto', label: '匹配IP' },
                        { value: 'custom', label: '自定义' },
                      ],
                      setLanguageMode,
                    )}
                    {languageMode === 'custom' ? (
                      <input
                        className="input-field mono"
                        style={{ flex: 1, minWidth: 180 }}
                        value={customLanguagesText}
                        onChange={(e) => setCustomLanguagesText(e.target.value)}
                        placeholder="en-US, en"
                      />
                    ) : (
                      <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                        当前随站点：{languages.join(', ')}
                      </span>
                    )}
                  </div>
                </div>

                <div style={{ ...rowStyle, alignItems: 'start' }}>
                  <span style={{ ...labelStyle, paddingTop: 6 }}>启动页</span>
                  <WebStartupUrlsEditor urls={startupUrls} onChange={setStartupUrls} disabled={submitting} />
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>备注</span>
                  <input className="input-field" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="请填写店铺备注" />
                </div>
              </div>
            )}
          </section>

          {/* 分区 4：浏览器高级设置 */}
          <section ref={(n) => { sectionRefs.current.advanced = n; }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button
              type="button"
              style={sectionHeaderStyle}
              onClick={() => {
                setActiveAnchor('advanced');
                setAdvancedOpen((v) => !v);
              }}
            >
              <span>浏览器高级设置</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{advancedOpen ? '⌃' : '⌄'}</span>
            </button>

            {advancedOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 6px' }}>
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: 9,
                    background: 'var(--warn-soft)',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                    fontSize: 12,
                    color: 'var(--ink-2)',
                    lineHeight: 1.55,
                  }}
                >
                  <strong style={{ color: 'var(--warn)' }}>安全提醒：</strong>
                  建议对浏览器环境有较深入了解的技术人员修改高级配置，若参数值设置异常，会影响该环境中店铺的正常使用！
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>时区</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    {renderSegmented(
                      timezoneMode,
                      [
                        { value: 'auto', label: '匹配IP' },
                        { value: 'custom', label: '自定义' },
                      ],
                      setTimezoneMode,
                    )}
                    {timezoneMode === 'custom' ? (
                      <input
                        className="input-field mono"
                        style={{ flex: 1, minWidth: 180 }}
                        value={timezone}
                        onChange={(e) => setTimezone(e.target.value)}
                        placeholder="America/Los_Angeles"
                      />
                    ) : (
                      <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)' }}>{timezone}</span>
                    )}
                  </div>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>WebRTC</span>
                  {renderSegmented(
                    webrtcMode,
                    [
                      { value: 'disable', label: '隐私' },
                      { value: 'real', label: '真实' },
                    ],
                    setWebrtcMode,
                  )}
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>WebGL 图像</span>
                  {renderSegmented(
                    webglNoise,
                    [
                      { value: 'noise', label: '噪音' },
                      { value: 'off', label: '真实' },
                    ],
                    setWebglNoise,
                  )}
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>Canvas</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    {renderSegmented(
                      canvasNoise,
                      [
                        { value: 'noise', label: '噪音' },
                        { value: 'off', label: '真实' },
                      ],
                      setCanvasNoise,
                    )}
                    <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>图像指纹相关设置需保持一致</span>
                  </div>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>Audio Context</span>
                  {renderSegmented(
                    audioNoise,
                    [
                      { value: 'noise', label: '噪音' },
                      { value: 'off', label: '真实' },
                    ],
                    setAudioNoise,
                  )}
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>ClientRects</span>
                  {renderSegmented(
                    clientRectsNoise,
                    [
                      { value: 'noise', label: '噪音' },
                      { value: 'off', label: '真实' },
                    ],
                    setClientRectsNoise,
                  )}
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>硬件并发数</span>
                  <select
                    className="input-field"
                    value={hardwareConcurrency}
                    onChange={(e) => setHardwareConcurrency(Number(e.target.value))}
                  >
                    {[4, 8, 10, 12, 16].map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </div>

                <div style={rowStyle}>
                  <span style={labelStyle}>设备内存</span>
                  <select
                    className="input-field"
                    value={deviceMemoryGb}
                    onChange={(e) => setDeviceMemoryGb(Number(e.target.value))}
                  >
                    {[4, 8, 16, 32].map((gb) => (
                      <option key={gb} value={gb}>{gb}GB</option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </section>
          </div>

          <aside
            aria-label="表单分区导航"
            style={{
              borderLeft: '1px solid var(--border-subtle)',
              padding: '20px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            {(
              [
                ['basic', '基础信息'],
                ['security', '安全设置'],
                ['env', '浏览器环境配置'],
                ['advanced', '高级设置'],
              ] as const
            ).map(([id, label]) => {
              const active = activeAnchor === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => jumpToSection(id)}
                  style={{
                    textAlign: 'left',
                    border: 0,
                    borderLeft: `2px solid ${active ? 'var(--cyan)' : 'transparent'}`,
                    background: 'transparent',
                    padding: '6px 8px',
                    fontSize: 12.5,
                    fontWeight: active ? 700 : 500,
                    color: active ? 'var(--cyan)' : 'var(--ink-2)',
                    cursor: 'pointer',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </aside>
        </div>

        <div className="web-bit-footer">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button
            type="submit"
            disabled={submitting || !name.trim() || quotaBlocked}
            className="btn btn-cta"
          >
            {submitting ? '正在保存店铺…' : '确定添加店铺'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function CreateProxyModal({ onClose }: { onClose: () => void }) {
  const { pushToast, refreshCloudData } = useConsoleStore();
  const [label, setLabel] = useState('');
  const [protocol, setProtocol] = useState<ProxyProtocol>('socks5');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('10808');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!label.trim() || !host.trim() || submitting) return;
    setSubmitting(true);
    try {
      await cloudApi.upsertProxy({
        label: label.trim(),
        protocol,
        host: host.trim(),
        port: Number(port),
        username: username.trim() || undefined,
        password: password || undefined,
        source: 'byo',
      });
      pushToast('ok', `代理「${label.trim()}」已信封加密保存至云端`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="添加自有代理节点" onClick={onClose}>
      <div className="glass-panel modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>添加自有代理节点（BYO）</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>节点名称 *</span>
            <input className="input-field" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="例如：UK 伦敦住宅出口" required />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr 90px', gap: 8 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>协议</span>
              <select className="input-field mono" value={protocol} onChange={(e) => setProtocol(e.target.value as ProxyProtocol)}>
                <option value="socks5">SOCKS5</option>
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>主机 / IP *</span>
              <input className="input-field mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="185.x.x.x" required />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>端口 *</span>
              <input className="input-field mono" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} required />
            </label>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>用户名（可选）</span>
              <input className="input-field mono" value={username} onChange={(e) => setUsername(e.target.value)} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>密码（服务端信封加密）</span>
              <input className="input-field mono" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="submit" disabled={submitting} className="btn btn-cta">
              {submitting ? '正在加密保存…' : '保存代理节点'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function CreateAccountModal({ profileId, onClose }: { profileId: Uuid; onClose: () => void }) {
  const { pushToast, refreshCloudData } = useConsoleStore();
  const [label, setLabel] = useState('');
  const [siteOrigin, setSiteOrigin] = useState('https://');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totpSecret, setTotpSecret] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await cloudApi.upsertAccount({
        profileId,
        label: label.trim(),
        siteOrigin: siteOrigin.trim(),
        username: username.trim(),
        password: password || undefined,
        totpSecret: totpSecret.trim() || undefined,
      });
      pushToast('ok', '账号凭据已托管加密保存，列表仅显示脱敏信息');
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="新增托管账号凭据" onClick={onClose}>
      <div className="glass-panel modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>新增零明文托管凭据</h3>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>凭据名称 *</span>
            <input className="input-field" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="例如：TikTok Seller UK" required />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>精确站点 Origin *</span>
            <input className="input-field mono" type="url" value={siteOrigin} onChange={(e) => setSiteOrigin(e.target.value)} placeholder="https://seller-uk.tiktok.com" required />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>登录账号 *</span>
              <input className="input-field mono" value={username} onChange={(e) => setUsername(e.target.value)} required />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>密码（永不回显）</span>
              <input className="input-field mono" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>TOTP 密钥（可选）</span>
            <input className="input-field mono" value={totpSecret} onChange={(e) => setTotpSecret(e.target.value)} placeholder="Base32 2FA 密钥" />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="submit" disabled={submitting} className="btn btn-cta">
              {submitting ? '正在加密入库…' : '保存托管凭据'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function MigrationBanner() {
  const { migrationSummary, setMigrationSummary, pushToast, refreshCloudData } = useConsoleStore();
  const [migrating, setMigrating] = useState(false);

  if (!migrationSummary?.hasLegacyData || migrationSummary.alreadyMigratedAt) return null;

  const handleMigrate = async () => {
    const bridge = getLocalBridge();
    if (!bridge || migrating) return;
    setMigrating(true);
    try {
      const result = await bridge.invoke('migration:uploadLocal', { includeLoginStates: true });
      setMigrationSummary({ ...migrationSummary, alreadyMigratedAt: result.migratedAt });
      pushToast(
        'ok',
        `本地存量数据已安全迁入云端：${result.importedProfiles} 台设备、${result.importedProxies} 条代理`,
      );
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setMigrating(false);
    }
  };

  return (
    <div
      className="surface-card"
      style={{
        padding: '12px 16px',
        borderColor: 'rgba(56,189,248,0.4)',
        background: 'var(--cyan-soft)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
      }}
    >
      <div style={{ fontSize: 12 }}>
        <strong>检测到本机旧版存量配置：</strong>
        {migrationSummary.profileCount} 个店铺环境、{migrationSummary.proxyCount} 个代理节点、
        {migrationSummary.accountCount} 条凭据（保留原指纹 Seed，永不变脸）。
      </div>
      <button type="button" disabled={migrating} className="btn btn-sm btn-cta" onClick={() => void handleMigrate()}>
        {migrating ? '正在迁移上云…' : '一键迁入当前云端空间'}
      </button>
    </div>
  );
}
