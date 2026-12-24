import { useState, type FormEvent } from 'react';
import type { Platform, ProxyProtocol, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { buildInitialFingerprint } from '../lib/fingerprint-helper.js';
import { getLocalBridge } from '../lib/bridge.js';
import { DualLayerChainEditor } from './RouteTopology.js';
import type { CustomDeviceDraftPreset } from './PurchaseDeviceModal.js';

export function CreateProfileModal({
  onClose,
  initialPreset,
}: {
  onClose: () => void;
  initialPreset?: CustomDeviceDraftPreset;
}) {
  const { proxies, groups, pushToast, refreshCloudData } = useConsoleStore();
  const [name, setName] = useState(initialPreset?.name ?? '');
  const [platformTag, setPlatformTag] = useState(initialPreset?.platformTag ?? 'tiktok');
  const [groupId, setGroupId] = useState('');
  const [proxyId, setProxyId] = useState('');
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<Uuid[]>([]);
  const [backupProxyId, setBackupProxyId] = useState('');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<Uuid[]>([]);
  const [failoverEnabled, setFailoverEnabled] = useState(true);
  const [osPlatform, setOsPlatform] = useState<Platform>('macos');
  const [timezone, setTimezone] = useState(initialPreset?.timezone ?? 'Europe/London');
  const [startupUrl, setStartupUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const seed = crypto.randomUUID();
      const fingerprint = buildInitialFingerprint({
        seed,
        platform: osPlatform,
        timezone,
        languages: timezone.startsWith('Asia/Tokyo') ? ['ja-JP', 'ja'] : ['en-GB', 'en-US', 'en'],
      });
      await cloudApi.createProfile({
        name: name.trim(),
        platformTag: platformTag || undefined,
        groupId: groupId || undefined,
        proxyId: proxyId || undefined,
        proxyUpstreamIds: proxyId ? proxyUpstreamIds : [],
        backupProxyId: backupProxyId || undefined,
        backupProxyUpstreamIds: backupProxyId ? backupProxyUpstreamIds : [],
        proxyFailover: { enabled: failoverEnabled },
        fingerprint,
        startupUrls: startupUrl.trim() ? [startupUrl.trim()] : [],
        notes: notes.trim() || undefined,
      });
      pushToast('ok', `已创建自定义隔离设备「${name.trim()}」`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label="创建自定义隔离设备" onClick={onClose}>
      <div className="glass-panel modal-card" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>创建自定义隔离设备</h3>
              <span className="badge badge-muted mono">CUSTOM DEVICE</span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
              自由组合前置代理与 L1 主链 / L2 备链两层容灾拓扑，并生成不可变确定性指纹 DNA
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '78vh', overflowY: 'auto' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>设备名称 *</span>
              <input className="input-field" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：英国 POP 主店" required />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>所属分组</span>
              <select className="input-field" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">未分组</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
            </label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>业务平台</span>
              <select className="input-field" value={platformTag} onChange={(e) => setPlatformTag(e.target.value)}>
                <option value="tiktok">TikTok Shop</option>
                <option value="amazon">Amazon</option>
                <option value="shopee">Shopee</option>
                <option value="shopify">Shopify</option>
                <option value="temu">Temu</option>
                <option value="custom">通用跨境站点</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>指纹系统与时区</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <select className="input-field" value={osPlatform} onChange={(e) => setOsPlatform(e.target.value as Platform)}>
                  <option value="macos">macOS</option>
                  <option value="windows">Windows</option>
                </select>
                <input className="input-field mono" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
              </div>
            </label>
          </div>

          {/* Interactive 2-Layer Multi-Hop Chain Builder */}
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

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>默认启动页（可选）</span>
              <input className="input-field mono" type="url" value={startupUrl} onChange={(e) => setStartupUrl(e.target.value)} placeholder="https://seller-uk.tiktok.com" />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>备注</span>
              <input className="input-field" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="运营小组或用途说明" />
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="submit" disabled={submitting} className="btn btn-cta">
              {submitting ? '正在写入云端…' : '创建自定义设备'}
            </button>
          </div>
        </form>
      </div>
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
