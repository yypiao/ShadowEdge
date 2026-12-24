import { useState, type FormEvent } from 'react';
import type { CloudProfile, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { DualLayerChainEditor } from './RouteTopology.js';

interface EditProfileModalProps {
  profile: CloudProfile;
  onClose: () => void;
}

const TIMEZONE_PRESETS = [
  'Europe/London',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Shanghai',
] as const;

export function EditProfileModal({ profile, onClose }: EditProfileModalProps) {
  const { proxies, groups, pushToast, refreshCloudData } = useConsoleStore();
  const [name, setName] = useState(profile.name);
  const [groupId, setGroupId] = useState(profile.groupId ?? '');
  const [platformTag, setPlatformTag] = useState(profile.platformTag ?? 'tiktok');
  const [notes, setNotes] = useState(profile.notes ?? '');
  const [startupUrlsText, setStartupUrlsText] = useState(profile.startupUrls.join('\n'));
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

  const selectedPrimary = proxies.find((px) => px.id === proxyId);
  const detectedTz = selectedPrimary?.lastHealth?.geo?.timezone;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const startupUrls = startupUrlsText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const nextFingerprint =
        timezone !== profile.fingerprint.timezone
          ? { ...profile.fingerprint, timezone }
          : undefined;
      await cloudApi.updateProfile(profile.id, {
        name: name.trim(),
        ...(groupId ? { groupId } : { groupId: null }),
        platformTag: platformTag || undefined,
        notes: notes.trim(),
        startupUrls,
        ...(proxyId ? { proxyId } : { proxyId: null }),
        proxyUpstreamIds: proxyId ? proxyUpstreamIds : [],
        ...(backupProxyId ? { backupProxyId } : { backupProxyId: null }),
        backupProxyUpstreamIds: backupProxyId ? backupProxyUpstreamIds : [],
        proxyFailover: { enabled: failoverEnabled },
        ...(nextFingerprint ? { fingerprint: nextFingerprint } : {}),
      });
      pushToast('ok', `已保存「${name.trim()}」设备与双层链路配置（运行中实例将在下次启动生效）`);
      await refreshCloudData();
      onClose();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay-center" role="dialog" aria-modal="true" aria-label={`编辑设备：${profile.name}`} onClick={onClose}>
      <div className="glass-panel modal-card" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>编辑隔离设备与双层代理链路</h3>
            <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
              {profile.name} · rev.{profile.revision}
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>×</button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '78vh', overflowY: 'auto' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>设备名称 *</span>
              <input className="input-field" value={name} onChange={(e) => setName(e.target.value)} required />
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
              <span style={{ fontSize: 12, color: 'var(--ink-2)', display: 'flex', justifyContent: 'space-between' }}>
                <span>指纹时区</span>
                {detectedTz && detectedTz !== timezone && (
                  <button
                    type="button"
                    style={{ border: 0, background: 'transparent', color: 'var(--cyan)', fontSize: 11, padding: 0 }}
                    onClick={() => setTimezone(detectedTz)}
                  >
                    对齐出口 ({detectedTz})
                  </button>
                )}
              </span>
              <input
                className="input-field mono"
                list="juejie-tz-presets"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
              />
              <datalist id="juejie-tz-presets">
                {TIMEZONE_PRESETS.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </label>
          </div>

          {/* Visual 2-Layer Multi-Hop Chain Builder */}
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

          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>默认启动页（每行一个 URL）</span>
            <textarea
              className="input-field mono"
              rows={2}
              value={startupUrlsText}
              onChange={(e) => setStartupUrlsText(e.target.value)}
              placeholder="https://seller-uk.tiktok.com"
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>备注</span>
            <input className="input-field" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="submit" disabled={submitting} className="btn btn-cta">
              {submitting ? '正在保存…' : '保存修改至云端'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
