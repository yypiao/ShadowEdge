import { useRef, useState, type FormEvent } from 'react';
import { FREE_CUSTOM_PROFILE_LIMIT, type ProfileProvisioningMode } from '@shadowedge/core/profile-provisioning';
import type { Platform, ProxyProtocol, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { buildInitialFingerprint } from '../lib/fingerprint-helper.js';
import { getLocalBridge } from '../lib/bridge.js';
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
  initialMode,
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

  const [mode, setMode] = useState<ProfileProvisioningMode>(
    initialMode ?? (initialPreset ? 'custom' : 'managed'),
  );
  const [activeSection, setActiveSection] = useState<'basic' | 'cookie' | 'proxy' | 'fingerprint'>('basic');
  const [name, setName] = useState(initialPreset?.name ?? '');
  const [tagsText, setTagsText] = useState('');
  const [platformTag, setPlatformTag] = useState(initialPreset?.platformTag ?? 'tiktok');
  const [groupId, setGroupId] = useState('');
  const [accountUsername, setAccountUsername] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountTotpSecret, setAccountTotpSecret] = useState('');
  const [allowMultiOpen, setAllowMultiOpen] = useState(true);
  const [startupUrls, setStartupUrls] = useState<string[]>([]);
  const [cookiesJson, setCookiesJson] = useState('');
  const [proxyId, setProxyId] = useState('');
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<Uuid[]>([]);
  const [backupProxyId, setBackupProxyId] = useState('');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<Uuid[]>([]);
  const [failoverEnabled, setFailoverEnabled] = useState(true);
  const [osPlatform, setOsPlatform] = useState<Platform>('macos');
  const [timezone, setTimezone] = useState(initialPreset?.timezone ?? 'Europe/London');
  const [seed, setSeed] = useState<string>(() => crypto.randomUUID());
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const sectionRefs = useRef<Record<'basic' | 'cookie' | 'proxy' | 'fingerprint', HTMLElement | null>>({
    basic: null,
    cookie: null,
    proxy: null,
    fingerprint: null,
  });

  const jumpTo = (id: 'basic' | 'cookie' | 'proxy' | 'fingerprint') => {
    setActiveSection(id);
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'managed') {
      onClose();
      onSwitchToPurchase?.();
      return;
    }
    if (customRemaining === 0) {
      pushToast('warn', `免费版最多支持 ${FREE_CUSTOM_PROFILE_LIMIT} 个自定义设备，请购买平台托管设备（不占额度）或清理闲置设备`);
      return;
    }
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const fingerprint = buildInitialFingerprint({
        seed,
        platform: osPlatform,
        timezone,
        languages: timezone.startsWith('Asia/Tokyo') ? ['ja-JP', 'ja'] : ['en-GB', 'en-US', 'en'],
      });
      const tags = tagsText.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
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

      pushToast('ok', `已创建自定义隔离设备「${name.trim()}」`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const previewFp = buildInitialFingerprint({
    seed,
    platform: osPlatform,
    timezone,
    languages: timezone.startsWith('Asia/Tokyo') ? ['ja-JP', 'ja'] : ['en-GB', 'en-US', 'en'],
  });

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="新建隔离设备" onClick={onClose}>
      <form className="glass-panel web-bit-modal" onSubmit={(e) => void handleSubmit(e)} onClick={(e) => e.stopPropagation()}>
        <div className="web-bit-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>新建窗口 / 隔离设备</h3>
            <span className={`badge mono ${customRemaining === 0 ? 'badge-danger' : 'badge-muted'}`}>
              免费自定义额度：{customUsed}/{FREE_CUSTOM_PROFILE_LIMIT}
            </span>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <div className="web-bit-shell">
          <nav className="web-bit-nav" aria-label="新建窗口分区">
            <button type="button" className={`web-bit-nav-btn${activeSection === 'basic' ? ' active' : ''}`} title="基础设置" onClick={() => jumpTo('basic')}>⚙</button>
            {mode === 'custom' && (
              <>
                <button type="button" className={`web-bit-nav-btn${activeSection === 'cookie' ? ' active' : ''}`} title="Cookie" onClick={() => jumpTo('cookie')}>🍪</button>
                <button type="button" className={`web-bit-nav-btn${activeSection === 'proxy' ? ' active' : ''}`} title="代理链路" onClick={() => jumpTo('proxy')}>🌐</button>
                <button type="button" className={`web-bit-nav-btn${activeSection === 'fingerprint' ? ' active' : ''}`} title="指纹设置" onClick={() => jumpTo('fingerprint')}>🛡</button>
              </>
            )}
          </nav>

          <div className="web-bit-body">
            {/* 双模式选择卡片：默认推荐平台托管设备 */}
            <div className="web-mode-grid" role="radiogroup" aria-label="设备创建模式">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'managed'}
                className={`web-mode-card${mode === 'managed' ? ' active' : ''}`}
                onClick={() => setMode('managed')}
              >
                <div className="web-mode-head">
                  <strong>购买 / 分配托管设备</strong>
                  <span className="badge badge-cyan">官方推荐</span>
                </div>
                <p>免配代理与指纹，系统自动分配独享纯净 IP 并锁定地区指纹，不占 20 个免费自定义额度。</p>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'custom'}
                className={`web-mode-card${mode === 'custom' ? ' active' : ''}`}
                onClick={() => setMode('custom')}
              >
                <div className="web-mode-head">
                  <strong>自定义设备（自带代理）</strong>
                  <span className={`badge ${customRemaining === 0 ? 'badge-danger' : 'badge-muted'}`}>
                    免费 {customUsed}/{FREE_CUSTOM_PROFILE_LIMIT}
                  </span>
                </div>
                <p>自由配置自有代理、L1/L2 双层热备链路与精简指纹，支持一键随机生成独立指纹。</p>
              </button>
            </div>

            {mode === 'managed' ? (
              <div className="web-bit-card web-managed-cta-box">
                <strong style={{ fontSize: 15 }}>官方托管设备 · 零配置即开即用</strong>
                <p style={{ margin: '6px 0 12px', fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>
                  无需手动配置代理协议、前置中转、时区或指纹参数。选择目标国家/地区与套餐后，系统自动下发独享纯净静态住宅 IP 并锁定一致指纹。
                </p>
                <ul style={{ margin: '0 0 14px', paddingLeft: 18, fontSize: 12.5, color: 'var(--ink-2)', display: 'grid', gap: 4 }}>
                  <li>支持美国、英国、日本、新加坡、德国、香港原生独享 IP</li>
                  <li>内置跨境双跳专线 + L2 容灾热备，到期提醒且绝不静默直连</li>
                  <li>不占用免费版 20 个自定义设备额度</li>
                </ul>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-cta"
                    onClick={() => {
                      onClose();
                      onSwitchToPurchase?.();
                    }}
                  >
                    前往选购平台托管设备 →
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setMode('custom')}
                  >
                    先用自定义模式（剩余 {customRemaining} 个免费额度）
                  </button>
                </div>
              </div>
            ) : (
              <>
                {customRemaining === 0 && (
                  <div className="web-quota-alert">
                    <div>
                      <strong>已达到免费版 20 个自定义设备上限</strong>
                      <p>托管设备不占自定义额度，可一键开通专属纯净 IP，或先清理闲置自定义设备。</p>
                    </div>
                    <button type="button" className="btn btn-sm btn-cta" onClick={() => setMode('managed')}>
                      切到托管设备
                    </button>
                  </div>
                )}

                {/* 基础设置 */}
                <section ref={(n) => { sectionRefs.current.basic = n; }} className="web-bit-section">
                  <h4 className="web-bit-section-title">基础设置</h4>
                  <div className="web-bit-card">
                    <div className="web-bit-grid-2">
                      <label className="web-bit-field">
                        <span>窗口名称</span>
                        <div className="web-input-counter-wrap">
                          <input className="input-field" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="例如：英国 POP 主店" required />
                          {name && <button type="button" className="web-inline-clear counter" onClick={() => setName('')}>✕</button>}
                          <span className="web-input-count">{name.length}/100</span>
                        </div>
                      </label>
                      <label className="web-bit-field">
                        <span>标签</span>
                        <input className="input-field" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="重点, 美区, 已验证" />
                      </label>
                      <label className="web-bit-field">
                        <span>选择分组</span>
                        <select className="input-field" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                          <option value="">未分组</option>
                          {groups.map((g) => (
                            <option key={g.id} value={g.id}>{g.name}</option>
                          ))}
                        </select>
                      </label>
                      <label className="web-bit-field">
                        <span>平台</span>
                        <select className="input-field" value={platformTag} onChange={(e) => setPlatformTag(e.target.value)}>
                          <option value="tiktok">TikTok Shop</option>
                          <option value="amazon">Amazon</option>
                          <option value="shopee">Shopee</option>
                          <option value="shopify">Shopify</option>
                          <option value="temu">Temu</option>
                          <option value="custom">通用跨境站点</option>
                        </select>
                      </label>
                      <label className="web-bit-field">
                        <span>用户名</span>
                        <input className="input-field" value={accountUsername} onChange={(e) => setAccountUsername(e.target.value)} placeholder="设置平台登录用户名" />
                      </label>
                      <label className="web-bit-field">
                        <span>密码</span>
                        <input className="input-field" type="password" autoComplete="new-password" value={accountPassword} onChange={(e) => setAccountPassword(e.target.value)} placeholder="设置平台登录密码" />
                      </label>
                      <label className="web-bit-field">
                        <span>2FA秘钥</span>
                        <input className="input-field" value={accountTotpSecret} onChange={(e) => setAccountTotpSecret(e.target.value)} placeholder="请输入秘钥或 otpauth:// 链接" />
                      </label>
                      <div className="web-bit-field">
                        <span>多开设置</span>
                        <div className="web-radio-row">
                          <label><input type="radio" name="web-create-multi" checked={allowMultiOpen} onChange={() => setAllowMultiOpen(true)} /> 允许</label>
                          <label><input type="radio" name="web-create-multi" checked={!allowMultiOpen} onChange={() => setAllowMultiOpen(false)} /> 不允许</label>
                        </div>
                      </div>
                    </div>

                    <label className="web-bit-field">
                      <span>备注</span>
                      <input className="input-field" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="请填写浏览器窗口备注" />
                    </label>

                    <div className="web-bit-field">
                      <span>打开指定网址</span>
                      <WebStartupUrlsEditor urls={startupUrls} onChange={setStartupUrls} disabled={submitting} />
                    </div>
                  </div>
                </section>

                {/* Cookie */}
                <section ref={(n) => { sectionRefs.current.cookie = n; }} className="web-bit-section">
                  <h4 className="web-bit-section-title">Cookie</h4>
                  <div className="web-bit-card">
                    <WebCookieSection value={cookiesJson} onChange={setCookiesJson} disabled={submitting} profileName={name || 'new-device'} />
                  </div>
                </section>

                {/* 代理链路 */}
                <section ref={(n) => { sectionRefs.current.proxy = n; }} className="web-bit-section">
                  <h4 className="web-bit-section-title">代理链路（L1 主链 / L2 备链）</h4>
                  <div className="web-bit-card">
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
                </section>

                {/* 指纹设置（精简 + 一键生成新指纹） */}
                <section ref={(n) => { sectionRefs.current.fingerprint = n; }} className="web-bit-section">
                  <h4 className="web-bit-section-title">指纹设置（系统强一致生成）</h4>
                  <div className="web-bit-card">
                    <div className="web-bit-grid-2">
                      <label className="web-bit-field">
                        <span>画像系统</span>
                        <select className="input-field" value={osPlatform} onChange={(e) => setOsPlatform(e.target.value as Platform)}>
                          <option value="macos">macOS</option>
                          <option value="windows">Windows</option>
                        </select>
                      </label>
                      <label className="web-bit-field">
                        <span>时区（IANA）</span>
                        <input className="input-field mono" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
                      </label>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                        指纹 Seed：{seed.slice(0, 18)}…
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setSeed(crypto.randomUUID());
                          pushToast('ok', '已一键生成全新一致指纹');
                        }}
                      >
                        ↻ 一键生成新指纹
                      </button>
                    </div>
                    <div className="web-fp-preview mono">
                      <div>UA：{previewFp.userAgent}</div>
                      <div>屏幕：{previewFp.screen.width}×{previewFp.screen.height}@{previewFp.screen.pixelRatio}x · CPU {previewFp.hardware.hardwareConcurrency} 核 · 内存 {previewFp.hardware.deviceMemoryGb}GB</div>
                      <div>WebGL：{previewFp.webgl.vendor} / {previewFp.webgl.renderer}</div>
                    </div>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>

        <div className="web-bit-footer">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button
            type="submit"
            disabled={submitting || (mode === 'custom' && (!name.trim() || customRemaining === 0))}
            className="btn btn-cta"
          >
            {submitting ? '正在写入云端…' : mode === 'managed' ? '前往选购托管设备' : '创建自定义设备'}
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
