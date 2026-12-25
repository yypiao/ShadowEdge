import { useRef, useState, type FormEvent } from 'react';
import type { CloudProfile, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { DualLayerChainEditor } from './RouteTopology.js';
import {
  WebCookieSection,
  WebStartupUrlsEditor,
  loadAllowMultiOpen,
  loadStoredCookieDraft,
  saveAllowMultiOpen,
  saveStoredCookieDraft,
  saveWebProfileAccount,
} from './ProfileBitEditors.js';

interface EditProfileModalProps {
  profile: CloudProfile;
  onClose: () => void;
  onOpenPurchase?: () => void;
}

type SectionId = 'basic' | 'cookie' | 'proxy' | 'fingerprint';

const TIMEZONE_PRESETS = [
  'Europe/London',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Shanghai',
] as const;

export function EditProfileModal({ profile, onClose, onOpenPurchase }: EditProfileModalProps) {
  const { proxies, groups, accounts, pushToast, refreshCloudData } = useConsoleStore();
  const primaryProxy = proxies.find((px) => px.id === profile.proxyId);
  const isManaged = primaryProxy?.source === 'managed';
  const existingAccount = accounts.find((a) => a.profileId === profile.id);

  const [activeSection, setActiveSection] = useState<SectionId>('basic');
  const [name, setName] = useState(profile.name);
  const [tagsText, setTagsText] = useState(profile.tags.join(', '));
  const [groupId, setGroupId] = useState(profile.groupId ?? '');
  const [platformTag, setPlatformTag] = useState(profile.platformTag ?? 'tiktok');
  const [accountUsername, setAccountUsername] = useState(existingAccount?.username ?? '');
  const [accountPassword, setAccountPassword] = useState('');
  const [accountTotpSecret, setAccountTotpSecret] = useState('');
  const [allowMultiOpen, setAllowMultiOpen] = useState(() => loadAllowMultiOpen(profile.id));
  const [notes, setNotes] = useState(profile.notes ?? '');
  const [startupUrls, setStartupUrls] = useState<string[]>(() => [...profile.startupUrls]);
  const [cookiesJson, setCookiesJson] = useState(() => loadStoredCookieDraft(profile.id));

  const [proxyId, setProxyId] = useState(profile.proxyId ?? '');
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<Uuid[]>([...profile.proxyUpstreamIds]);
  const [backupProxyId, setBackupProxyId] = useState(profile.backupProxyId ?? '');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<Uuid[]>([
    ...profile.backupProxyUpstreamIds,
  ]);
  const [failoverEnabled, setFailoverEnabled] = useState(
    profile.proxyFailover?.enabled !== false,
  );
  const [timezone, setTimezone] = useState(profile.fingerprint.timezone);
  const [submitting, setSubmitting] = useState(false);

  const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
    basic: null,
    cookie: null,
    proxy: null,
    fingerprint: null,
  });

  const selectedPrimary = proxies.find((px) => px.id === proxyId);
  const detectedTz = selectedPrimary?.lastHealth?.geo?.timezone;

  const jumpTo = (id: SectionId) => {
    setActiveSection(id);
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(profile.id);
      pushToast('ok', '已复制窗口 ID');
    } catch {
      pushToast('warn', `窗口 ID：${profile.id}`);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const nextTags = tagsText.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
      const nextFingerprint =
        !isManaged && timezone !== profile.fingerprint.timezone
          ? { ...profile.fingerprint, timezone }
          : undefined;

      await cloudApi.updateProfile(profile.id, {
        name: name.trim(),
        tags: nextTags,
        ...(groupId ? { groupId } : { groupId: null }),
        platformTag: platformTag || undefined,
        notes: notes.trim(),
        startupUrls,
        ...(!isManaged
          ? {
              ...(proxyId ? { proxyId } : { proxyId: null }),
              proxyUpstreamIds: proxyId ? proxyUpstreamIds : [],
              ...(backupProxyId ? { backupProxyId } : { backupProxyId: null }),
              backupProxyUpstreamIds: backupProxyId ? backupProxyUpstreamIds : [],
              proxyFailover: { enabled: failoverEnabled },
              ...(nextFingerprint ? { fingerprint: nextFingerprint } : {}),
            }
          : {}),
      });

      const accountChanged = Boolean(
        accountPassword ||
        accountTotpSecret.trim() ||
        (accountUsername.trim() && accountUsername.trim() !== (existingAccount?.username ?? '')),
      );
      if (accountChanged) {
        await saveWebProfileAccount({
          profileId: profile.id,
          profileName: name.trim(),
          platformTag: platformTag || undefined,
          startupUrls,
          existing: existingAccount,
          username: accountUsername,
          password: accountPassword,
          totpSecret: accountTotpSecret,
        });
      }

      saveAllowMultiOpen(profile.id, allowMultiOpen);
      saveStoredCookieDraft(profile.id, cookiesJson);

      pushToast('ok', `已保存「${name.trim()}」窗口配置（运行中实例将在下次启动生效）`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label={`编辑窗口：${profile.name}`} onClick={onClose}>
      <form className="glass-panel web-bit-modal" onSubmit={(e) => void handleSubmit(e)} onClick={(e) => e.stopPropagation()}>
        <div className="web-bit-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              编辑窗口{profile.displayOrder ? `（序号：${profile.displayOrder}）` : ''}
            </h3>
            <span className={`badge mono ${isManaged ? 'badge-cyan' : 'badge-muted'}`}>
              {isManaged ? '平台托管设备' : '自定义设备'}
            </span>
            <button type="button" className="web-link-btn" onClick={() => void copyId()}>复制ID</button>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <div className="web-bit-shell">
          <nav className="web-bit-nav" aria-label="编辑窗口分区">
            <button type="button" className={`web-bit-nav-btn${activeSection === 'basic' ? ' active' : ''}`} title="基础设置" onClick={() => jumpTo('basic')}>⚙</button>
            <button type="button" className={`web-bit-nav-btn${activeSection === 'cookie' ? ' active' : ''}`} title="Cookie" onClick={() => jumpTo('cookie')}>🍪</button>
            <button type="button" className={`web-bit-nav-btn${activeSection === 'proxy' ? ' active' : ''}`} title={isManaged ? '托管设备' : '代理链路'} onClick={() => jumpTo('proxy')}>🌐</button>
            {!isManaged && (
              <button type="button" className={`web-bit-nav-btn${activeSection === 'fingerprint' ? ' active' : ''}`} title="指纹设置" onClick={() => jumpTo('fingerprint')}>🛡</button>
            )}
          </nav>

          <div className="web-bit-body">
            {/* 基础设置 */}
            <section ref={(n) => { sectionRefs.current.basic = n; }} className="web-bit-section">
              <h4 className="web-bit-section-title">基础设置</h4>
              <div className="web-bit-card">
                <div className="web-bit-grid-2">
                  <label className="web-bit-field">
                    <span>窗口名称</span>
                    <div className="web-input-counter-wrap">
                      <input className="input-field" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} required />
                      {name && <button type="button" className="web-inline-clear counter" onClick={() => setName('')}>✕</button>}
                      <span className="web-input-count">{name.length}/100</span>
                    </div>
                  </label>
                  <label className="web-bit-field">
                    <span>标签</span>
                    <input className="input-field" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="多个标签用逗号分隔，如：重点, 日区" />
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
                    <input
                      className="input-field"
                      type="password"
                      autoComplete="new-password"
                      value={accountPassword}
                      onChange={(e) => setAccountPassword(e.target.value)}
                      placeholder={existingAccount ? '已加密保存，留空保持不变' : '设置平台登录密码'}
                    />
                  </label>
                  <label className="web-bit-field">
                    <span>2FA秘钥</span>
                    <input
                      className="input-field"
                      value={accountTotpSecret}
                      onChange={(e) => setAccountTotpSecret(e.target.value)}
                      placeholder={existingAccount?.totp ? '已加密保存，输入新秘钥可替换' : '请输入秘钥或 otpauth:// 链接'}
                    />
                  </label>
                  <div className="web-bit-field">
                    <span>多开设置</span>
                    <div className="web-radio-row">
                      <label><input type="radio" name="web-edit-multi" checked={allowMultiOpen} onChange={() => setAllowMultiOpen(true)} /> 允许</label>
                      <label><input type="radio" name="web-edit-multi" checked={!allowMultiOpen} onChange={() => setAllowMultiOpen(false)} /> 不允许</label>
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
                <WebCookieSection value={cookiesJson} onChange={setCookiesJson} disabled={submitting} profileName={name || profile.name} />
              </div>
            </section>

            {/* 代理 / 托管设备 */}
            <section ref={(n) => { sectionRefs.current.proxy = n; }} className="web-bit-section">
              <h4 className="web-bit-section-title">{isManaged ? '平台托管设备（自动保障）' : '代理链路（L1 主链 / L2 备链）'}</h4>
              <div className="web-bit-card">
                {isManaged ? (
                  <div className="web-managed-readonly">
                    <div>
                      <strong>{primaryProxy?.label ?? '官方托管设备'}</strong>
                      <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ink-2)' }}>
                        独享纯净 IP 与地区指纹（{profile.fingerprint.platform} · {profile.fingerprint.timezone}）已自动对齐并锁定，无需手动配置。
                      </p>
                      {primaryProxy?.expiresAt && (
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 6 }}>
                          到期时间：{new Date(primaryProxy.expiresAt).toLocaleDateString('zh-CN')}
                        </div>
                      )}
                    </div>
                    {onOpenPurchase && (
                      <button type="button" className="btn btn-sm btn-cta" onClick={() => { onClose(); onOpenPurchase(); }}>
                        续费 / 增购设备
                      </button>
                    )}
                  </div>
                ) : (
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
                )}
              </div>
            </section>

            {/* 指纹环境（自定义模式） */}
            {!isManaged && (
              <section ref={(n) => { sectionRefs.current.fingerprint = n; }} className="web-bit-section">
                <h4 className="web-bit-section-title">指纹环境</h4>
                <div className="web-bit-card">
                  <label className="web-bit-field">
                    <span style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>指纹时区</span>
                      {detectedTz && detectedTz !== timezone && (
                        <button type="button" className="web-link-btn" onClick={() => setTimezone(detectedTz)}>
                          对齐出口 ({detectedTz})
                        </button>
                      )}
                    </span>
                    <input className="input-field mono" list="juejie-tz-presets" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
                    <datalist id="juejie-tz-presets">
                      {TIMEZONE_PRESETS.map((tz) => (
                        <option key={tz} value={tz} />
                      ))}
                    </datalist>
                  </label>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                    底层 UA / WebGL / 硬件参数已与 Seed 强一致锁定，避免手动改崩触发风控。
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>

        <div className="web-bit-footer">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" disabled={submitting || !name.trim()} className="btn btn-cta">
            {submitting ? '保存中…' : '保存修改'}
          </button>
        </div>
      </form>
    </div>
  );
}
