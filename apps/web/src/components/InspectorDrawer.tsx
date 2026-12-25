import { useEffect, useState, type FormEvent } from 'react';
import type { CloudAccount, CloudProfile, CloudProfileStateMeta, Uuid } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { dnaColorsFromSeed, formatSeedCode } from '../lib/fingerprint-helper.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND, brandKernelLabel } from '../lib/brand.js';
import { PlatformChip } from './BrandMark.js';
import { DualLayerChainEditor, DualLayerRouteDiagram } from './RouteTopology.js';

interface InspectorDrawerProps {
  onLaunch: (profile: CloudProfile) => void;
  onStop: (profileId: string) => void;
  onFocus: (profileId: string) => void;
  onForceTakeover: (profileId: string) => void;
  onOpenAddAccount: (profileId: string) => void;
}

type DrawerTab = 'overview' | 'config' | 'dna' | 'states' | 'vault';

const TIMEZONE_PRESETS = [
  'Europe/London',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Shanghai',
] as const;

export function InspectorDrawer({
  onLaunch,
  onStop,
  onFocus,
  onForceTakeover,
  onOpenAddAccount,
}: InspectorDrawerProps) {
  const {
    selectedProfileId,
    selectProfile,
    profiles,
    groups,
    proxies,
    accounts,
    runtimeByProfile,
    healthCheckByProfile,
    checkingProfileIds,
    checkProfileHealth,
    pushToast,
    refreshCloudData,
  } = useConsoleStore();
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [busyAction, setBusyAction] = useState(false);
  const [stateHistory, setStateHistory] = useState<CloudProfileStateMeta[]>([]);
  const [loadingStates, setLoadingStates] = useState(false);

  // 原地双层链路编辑状态
  const [editingRoute, setEditingRoute] = useState(false);
  const [savingRoute, setSavingRoute] = useState(false);
  const [proxyId, setProxyId] = useState('');
  const [proxyUpstreamIds, setProxyUpstreamIds] = useState<Uuid[]>([]);
  const [backupProxyId, setBackupProxyId] = useState('');
  const [backupProxyUpstreamIds, setBackupProxyUpstreamIds] = useState<Uuid[]>([]);
  const [failoverEnabled, setFailoverEnabled] = useState(true);

  // 基础配置 Tab 状态
  const [savingConfig, setSavingConfig] = useState(false);
  const [name, setName] = useState('');
  const [groupId, setGroupId] = useState('');
  const [platformTag, setPlatformTag] = useState('tiktok');
  const [timezone, setTimezone] = useState('');
  const [startupUrlsText, setStartupUrlsText] = useState('');
  const [notes, setNotes] = useState('');

  const profile = profiles.find((p) => p.id === selectedProfileId);

  // 切换设备或外部更新后，同步表单初始值并退出原地链路编辑
  useEffect(() => {
    if (!profile) return;
    setEditingRoute(false);
    setProxyId(profile.proxyId ?? '');
    setProxyUpstreamIds([...profile.proxyUpstreamIds]);
    setBackupProxyId(profile.backupProxyId ?? '');
    setBackupProxyUpstreamIds([...profile.backupProxyUpstreamIds]);
    setFailoverEnabled(profile.proxyFailover?.enabled !== false);
    setName(profile.name);
    setGroupId(profile.groupId ?? '');
    setPlatformTag(profile.platformTag ?? 'tiktok');
    setTimezone(profile.fingerprint.timezone);
    setStartupUrlsText(profile.startupUrls.join('\n'));
    setNotes(profile.notes ?? '');
  }, [profile?.id, profile?.revision]);

  useEffect(() => {
    if (!selectedProfileId || tab !== 'states') return;
    let disposed = false;
    setLoadingStates(true);
    void cloudApi
      .listProfileStates(selectedProfileId)
      .then((list) => {
        if (!disposed) setStateHistory(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!disposed) setLoadingStates(false);
      });
    return () => {
      disposed = true;
    };
  }, [selectedProfileId, tab]);

  useEffect(() => {
    if (!selectedProfileId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingRoute) {
          setEditingRoute(false);
          return;
        }
        selectProfile(undefined);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const idx = profiles.findIndex((p) => p.id === selectedProfileId);
        if (idx < 0 || profiles.length < 2) return;
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
        e.preventDefault();
        const nextIdx =
          (idx + (e.key === 'ArrowDown' ? 1 : -1) + profiles.length) % profiles.length;
        selectProfile(profiles[nextIdx]!.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedProfileId, profiles, selectProfile, editingRoute]);

  if (!profile) return null;

  const rt = runtimeByProfile[profile.id];
  const hc = healthCheckByProfile[profile.id];
  const isChecking = Boolean(checkingProfileIds[profile.id]);
  const isRunning = rt?.status === 'running';
  const isLaunching = rt?.status === 'launching';
  const profileAccounts = accounts.filter((a) => a.profileId === profile.id);
  const dnaColors = dnaColorsFromSeed(profile.fingerprint.seed);
  const currentIdx = profiles.findIndex((p) => p.id === profile.id);
  const selectedPrimary = proxies.find((px) => px.id === (editingRoute ? proxyId : profile.proxyId));
  const detectedTz = hc?.geoAlignment.exitTimezone ?? selectedPrimary?.lastHealth?.geo?.timezone;

  const switchProfileByOffset = (delta: number) => {
    if (profiles.length < 2 || currentIdx < 0) return;
    const nextIdx = (currentIdx + delta + profiles.length) % profiles.length;
    selectProfile(profiles[nextIdx]!.id);
  };

  const handleSaveRoute = async () => {
    if (savingRoute) return;
    setSavingRoute(true);
    try {
      await cloudApi.updateProfile(profile.id, {
        ...(proxyId ? { proxyId } : { proxyId: null }),
        proxyUpstreamIds: proxyId ? proxyUpstreamIds : [],
        ...(backupProxyId ? { backupProxyId } : { backupProxyId: null }),
        backupProxyUpstreamIds: backupProxyId ? backupProxyUpstreamIds : [],
        proxyFailover: { enabled: failoverEnabled },
      });
      setEditingRoute(false);
      pushToast('ok', `已更新「${profile.name}」双层链路配置`);
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSavingRoute(false);
    }
  };

  const handleCancelRouteEdit = () => {
    setProxyId(profile.proxyId ?? '');
    setProxyUpstreamIds([...profile.proxyUpstreamIds]);
    setBackupProxyId(profile.backupProxyId ?? '');
    setBackupProxyUpstreamIds([...profile.backupProxyUpstreamIds]);
    setFailoverEnabled(profile.proxyFailover?.enabled !== false);
    setEditingRoute(false);
  };

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || savingConfig) return;
    setSavingConfig(true);
    try {
      const startupUrls = startupUrlsText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const nextFingerprint =
        timezone && timezone !== profile.fingerprint.timezone
          ? { ...profile.fingerprint, timezone }
          : undefined;
      await cloudApi.updateProfile(profile.id, {
        name: name.trim(),
        ...(groupId ? { groupId } : { groupId: null }),
        platformTag: platformTag || undefined,
        notes: notes.trim(),
        startupUrls,
        ...(nextFingerprint ? { fingerprint: nextFingerprint } : {}),
      });
      pushToast('ok', `已保存「${name.trim()}」基础配置（运行中实例将在下次启动生效）`);
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAutofill = async (account: CloudAccount) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `请在${BRAND.browserNameZh}内运行以启用主进程零明文代填`);
      return;
    }
    setBusyAction(true);
    try {
      const ticket = await cloudApi.issueAutofillTicket(account.id);
      await bridge.invoke('account:autofill', {
        profileId: profile.id,
        accountId: account.id,
        autofillTicket: ticket.autofillTicket,
      });
      pushToast('ok', `已向「${account.label}」完成主进程零明文自动填充`);
      void refreshCloudData();
    } catch (error) {
      pushToast('error', formatError(error));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!window.confirm(`确定将「${profile.name}」移入回收站吗？`)) return;
    setBusyAction(true);
    try {
      await cloudApi.softDeleteProfile(profile.id);
      selectProfile(undefined);
      pushToast('info', `已将「${profile.name}」移入回收站`);
      await refreshCloudData();
    } catch (error) {
      pushToast('error', formatError(error));
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div
      className="overlay-center"
      role="dialog"
      aria-modal="true"
      aria-label={`设备详情：${profile.name}`}
      onClick={() => selectProfile(undefined)}
    >
      <div
        className="glass-panel modal-card"
        style={{
          width: 'min(840px, 94vw)',
          maxWidth: 840,
          height: 'min(760px, 88vh)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: '16px 20px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className="dna-strip" aria-hidden="true">
                {dnaColors.map((c, i) => (
                  <span key={i} className="dna-bar" style={{ background: c }} />
                ))}
              </span>
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {profile.name}
              </h2>
            </div>
            <div className="mono" style={{ marginTop: 5, fontSize: 11, color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <PlatformChip platformTag={profile.platformTag} />
              <span>·</span>
              <span>{brandKernelLabel(profile.kernelVersion)}</span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {profiles.length > 1 && (
              <div style={{ display: 'inline-flex', gap: 4, marginRight: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="上一台设备 (↑)"
                  aria-label="上一台设备"
                  onClick={() => switchProfileByOffset(-1)}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="下一台设备 (↓)"
                  aria-label="下一台设备"
                  onClick={() => switchProfileByOffset(1)}
                >
                  ›
                </button>
              </div>
            )}
            {isRunning ? (
              <>
                <button type="button" className="btn btn-sm btn-cyan" onClick={() => onFocus(profile.id)}>
                  聚焦窗口
                </button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => onStop(profile.id)}>
                  停止
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={isLaunching}
                className="btn btn-sm btn-cta"
                onClick={() => onLaunch(profile)}
              >
                {isLaunching ? '启动中…' : '启动设备'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              aria-label="关闭设备详情"
              onClick={() => selectProfile(undefined)}
            >
              ×
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div style={{ display: 'flex', gap: 4, padding: '0 20px', borderBottom: '1px solid var(--border-subtle)', flexShrink: 0 }}>
          {(
            [
              ['overview', '概览与链路'],
              ['config', '基础配置'],
              ['dna', '指纹 DNA'],
              ['states', '登录态时间轴'],
              ['vault', `凭据 (${profileAccounts.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`subnav-btn${tab === key ? ' active' : ''}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tab === 'overview' && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 650 }}>双层多跳代理拓扑（L1 主链 / L2 备链）</span>
                  {editingRoute ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={savingRoute}
                        onClick={handleCancelRouteEdit}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-cta"
                        disabled={savingRoute}
                        onClick={() => void handleSaveRoute()}
                      >
                        {savingRoute ? '保存中…' : '保存链路'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-cyan"
                      onClick={() => setEditingRoute(true)}
                    >
                      编辑双层链路
                    </button>
                  )}
                </div>

                {editingRoute ? (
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
                ) : (
                  <DualLayerRouteDiagram
                    proxies={proxies}
                    proxyId={profile.proxyId}
                    proxyUpstreamIds={profile.proxyUpstreamIds}
                    backupProxyId={profile.backupProxyId}
                    backupProxyUpstreamIds={profile.backupProxyUpstreamIds}
                    failoverEnabled={profile.proxyFailover?.enabled !== false}
                    exitIp={rt?.exitIp}
                    timezone={profile.fingerprint.timezone}
                    proxyStatus={rt?.proxyStatus}
                    healthCheck={hc}
                  />
                )}
              </div>

              {/* Device Health Check Report Card */}
              <div className="surface-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 650 }}>设备综合体检报告</span>
                    {hc && (
                      <span
                        className={`badge mono ${
                          hc.status === 'healthy'
                            ? 'badge-ok'
                            : hc.status === 'degraded'
                              ? 'badge-warn'
                              : 'badge-danger'
                        }`}
                      >
                        {hc.status === 'healthy' ? '体检通过' : hc.status === 'degraded' ? '存在告警' : '存在阻断项'}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-cyan"
                    disabled={isChecking || isLaunching}
                    onClick={() => void checkProfileHealth(profile.id).catch(() => undefined)}
                  >
                    {isChecking ? '检测中…' : hc ? '重新体检' : '开始体检'}
                  </button>
                </div>

                {!hc ? (
                  <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                    尚未执行设备体检。点击「开始体检」可一次校验 L1/L2 多跳代理连通性、真实出口 IP、时区/地理对齐与指纹自洽性。
                  </div>
                ) : (
                  <>
                    <div className="mono" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 11.5 }}>
                      <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                        <div style={{ color: 'var(--ink-3)', fontSize: 10.5 }}>L1 主链实测</div>
                        <div style={{ marginTop: 4, fontWeight: 600, color: hc.directMode ? 'var(--warn)' : hc.primary?.reachable ? 'var(--ok)' : 'var(--danger)' }}>
                          {hc.directMode
                            ? '宿主机直连'
                            : hc.primary?.reachable
                              ? `可达 · ${hc.primary.latencyMs ?? '—'} ms`
                              : '不可达'}
                        </div>
                        <div style={{ marginTop: 2, color: 'var(--ink-2)', fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={hc.primary?.exitIp ? `${hc.primary.exitIp}${hc.primary.geo?.country ? ` (${hc.primary.geo.country})` : ''}` : hc.primary?.error}>
                          {hc.primary?.exitIp
                            ? `出口 ${hc.primary.exitIp}${hc.primary.geo?.countryCode ? ` · ${hc.primary.geo.countryCode}` : ''}`
                            : hc.primary?.error ?? '—'}
                        </div>
                      </div>

                      <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                        <div style={{ color: 'var(--ink-3)', fontSize: 10.5 }}>L2 备链实测</div>
                        <div style={{ marginTop: 4, fontWeight: 600, color: !hc.backup ? 'var(--ink-3)' : hc.backup.reachable ? 'var(--ok)' : 'var(--danger)' }}>
                          {!hc.backup
                            ? '未配置热备'
                            : hc.backup.reachable
                              ? `可达 · ${hc.backup.latencyMs ?? '—'} ms`
                              : '不可达'}
                        </div>
                        <div style={{ marginTop: 2, color: 'var(--ink-2)', fontSize: 10.5 }}>
                          {hc.backup?.exitIp
                            ? `出口 ${hc.backup.exitIp}`
                            : hc.backup?.error ?? '单链模式'}
                        </div>
                      </div>

                      <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                        <div style={{ color: 'var(--ink-3)', fontSize: 10.5 }}>时区 / 地理对齐</div>
                        <div style={{ marginTop: 4, fontWeight: 600, color: hc.geoAlignment.status === 'aligned' ? 'var(--ok)' : hc.geoAlignment.status === 'mismatch' ? 'var(--danger)' : 'var(--ink-3)' }}>
                          {hc.geoAlignment.status === 'aligned'
                            ? '已对齐'
                            : hc.geoAlignment.status === 'mismatch'
                              ? '存在偏差'
                              : '已跳过'}
                        </div>
                        <div style={{ marginTop: 2, color: 'var(--ink-2)', fontSize: 10.5 }}>
                          {hc.geoAlignment.detail ?? hc.geoAlignment.fingerprintTimezone}
                        </div>
                      </div>

                      <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                        <div style={{ color: 'var(--ink-3)', fontSize: 10.5 }}>指纹自洽审计</div>
                        <div style={{ marginTop: 4, fontWeight: 600, color: hc.fingerprintAudit.consistent ? 'var(--ok)' : 'var(--danger)' }}>
                          {hc.fingerprintAudit.consistent ? '全部维度自洽' : `发现 ${hc.fingerprintAudit.issues.length} 项异常`}
                        </div>
                        <div style={{ marginTop: 2, color: 'var(--ink-2)', fontSize: 10.5 }}>
                          检测时间 {new Date(hc.checkedAt).toLocaleTimeString()}
                        </div>
                      </div>
                    </div>

                    {hc.issues.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {hc.issues.map((issue, idx) => (
                          <div
                            key={`${issue.code}-${idx}`}
                            className="mono"
                            style={{
                              fontSize: 11,
                              padding: '6px 9px',
                              borderRadius: 7,
                              background: issue.severity === 'error' ? 'var(--danger-soft)' : 'var(--warn-soft)',
                              color: issue.severity === 'error' ? 'var(--danger)' : 'var(--warn)',
                            }}
                          >
                            {issue.severity === 'error' ? '✕' : '!'} {issue.message}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端租约状态</div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                    {profile.lease
                      ? `${profile.lease.holderDisplayName} (${profile.lease.holderDeviceName})`
                      : '空闲（未锁定）'}
                  </div>
                  {profile.lease && (
                    <button
                      type="button"
                      className="btn btn-sm btn-warn"
                      style={{ marginTop: 8 }}
                      onClick={() => onForceTakeover(profile.id)}
                    >
                      管理员强制释放租约
                    </button>
                  )}
                </div>
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端登录态代际</div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                    {profile.latestStateGeneration ? `Generation #${profile.latestStateGeneration}` : '尚未上传云端快照'}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 4 }}>
                    AES-256-GCM 托管加密
                  </div>
                </div>
              </div>

              {profile.notes && (
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)', marginBottom: 4 }}>备注</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', whiteSpace: 'pre-wrap' }}>{profile.notes}</div>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, marginTop: 'auto', paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!getLocalBridge()}
                  onClick={() => void getLocalBridge()?.invoke('profile:openDownloadsFolder', profile.id)}
                >
                  打开本地下载目录
                </button>
                <button
                  type="button"
                  disabled={busyAction || isRunning}
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void handleDeleteProfile()}
                >
                  移入回收站
                </button>
              </div>
            </>
          )}

          {tab === 'config' && (
            <form onSubmit={(e) => void handleSaveConfig(e)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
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

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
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
                        style={{ border: 0, background: 'transparent', color: 'var(--cyan)', fontSize: 11, padding: 0, cursor: 'pointer' }}
                        onClick={() => setTimezone(detectedTz)}
                      >
                        对齐出口 ({detectedTz})
                      </button>
                    )}
                  </span>
                  <input
                    className="input-field mono"
                    list="juejie-inspector-tz-presets"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                  />
                  <datalist id="juejie-inspector-tz-presets">
                    {TIMEZONE_PRESETS.map((tz) => (
                      <option key={tz} value={tz} />
                    ))}
                  </datalist>
                </label>
              </div>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>启动时自动打开网址（每行一个）</span>
                <textarea
                  className="input-field mono"
                  rows={3}
                  placeholder="https://seller-uk.tiktok.com"
                  value={startupUrlsText}
                  onChange={(e) => setStartupUrlsText(e.target.value)}
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>备注</span>
                <textarea
                  className="input-field"
                  rows={2}
                  placeholder="可记录店铺归属、负责人或注意事项"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
                <button type="submit" disabled={savingConfig} className="btn btn-cta">
                  {savingConfig ? '保存中…' : '保存基础配置'}
                </button>
              </div>
            </form>
          )}

          {tab === 'dna' && (
            <>
              <div className="surface-card" style={{ padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="dna-strip">
                    {dnaColors.map((c, i) => (
                      <span key={i} className="dna-bar" style={{ background: c }} />
                    ))}
                  </span>
                  <div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                      SEED · {formatSeedCode(profile.fingerprint.seed)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                      不可变确定性种子 · Catalog {profile.fingerprint.catalogVersion}
                    </div>
                  </div>
                </div>
                <span className="badge badge-ok mono">DETERMINISTIC</span>
              </div>

              <div className="surface-card mono" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 9, fontSize: 11 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>PLATFORM</span>
                  <span>{profile.fingerprint.platform} / {profile.fingerprint.userAgentData.architecture}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>TIMEZONE</span>
                  <span style={{ color: 'var(--cyan)' }}>{profile.fingerprint.timezone}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>LANGUAGES</span>
                  <span>{profile.fingerprint.languages.join(', ')}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>HARDWARE</span>
                  <span>{profile.fingerprint.hardware.hardwareConcurrency} Cores · {profile.fingerprint.hardware.deviceMemoryGb} GB</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>WEBGL</span>
                  <span style={{ textAlign: 'right' }}>{profile.fingerprint.webgl.renderer}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>NOISE POLICY</span>
                  <span>Canvas:{profile.fingerprint.canvas} · Audio:{profile.fingerprint.audio} · WebRTC:{profile.fingerprint.webrtc.mode}</span>
                </div>
                <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-subtle)', color: 'var(--ink-2)', wordBreak: 'break-all' }}>
                  {profile.fingerprint.userAgent}
                </div>
              </div>
            </>
          )}

          {tab === 'states' && (
            <>
              <div className="surface-card" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontWeight: 650 }}>云端加密登录态版本历史</div>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                    关窗自动捕获 Cookie / LocalStorage / IndexedDB / OPFS 并托管信封加密上传
                  </div>
                </div>
                <span className="badge badge-ok mono">AES-256-GCM</span>
              </div>

              {loadingStates ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  正在加载云端登录态代际记录…
                </div>
              ) : stateHistory.length === 0 ? (
                <div className="surface-card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  暂无云端登录态快照。在客户端内启动并正常关闭一次该设备后，会自动生成 Generation #1。
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {stateHistory.map((item, idx) => (
                    <div
                      key={item.generation}
                      className="surface-card"
                      style={{ padding: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
                    >
                      <div>
                        <div className="mono" style={{ fontWeight: 650, fontSize: 12 }}>
                          v{item.generation} ·{' '}
                          {item.reason === 'restore' ? '版本回滚' : item.reason === 'manual' ? '手动检查点' : '关窗自动快照'}
                          {idx === 0 && (
                            <span className="badge badge-cyan mono" style={{ marginLeft: 8 }}>LATEST</span>
                          )}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 3 }}>
                          Cookies {item.cookieCount} · Origins {item.originCount} · OPFS {item.opfsFileCount} · Tabs {item.openTabCount}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                          {item.deviceName} · {item.capturedAt.replace('T', ' ').slice(0, 19)}
                        </div>
                      </div>
                      {idx > 0 && (
                        <button
                          type="button"
                          disabled={busyAction || isRunning}
                          className="btn btn-sm btn-cyan"
                          onClick={async () => {
                            if (!window.confirm(`确定将云端最新登录态回滚到 v${item.generation} 吗？（会以新版本保存，不覆盖历史记录）`)) return;
                            setBusyAction(true);
                            try {
                              const next = await cloudApi.restoreProfileState(profile.id, item.generation);
                              pushToast('ok', `已回滚至 v${item.generation}，生成新云端版本 v${next.generation}`);
                              const updated = await cloudApi.listProfileStates(profile.id);
                              setStateHistory(updated);
                              await refreshCloudData();
                            } catch (err) {
                              pushToast('error', formatError(err));
                            } finally {
                              setBusyAction(false);
                            }
                          }}
                        >
                          回滚此代际
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === 'vault' && (
            <>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--ok-soft)',
                  color: 'var(--ok)',
                  fontSize: 12,
                }}
              >
                安全红线：云端列表仅展示脱敏用户名，明文密码永不回传 Web；点击代填时由本地引擎凭 30 秒单次票据直接通过 CDP 注入页面。
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-sm btn-cta" onClick={() => onOpenAddAccount(profile.id)}>
                  ＋ 新增托管凭据
                </button>
              </div>

              {profileAccounts.length === 0 ? (
                <div className="surface-card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  该店铺尚未绑定登录凭据
                </div>
              ) : (
                profileAccounts.map((acc) => (
                  <div key={acc.id} className="surface-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                      <div>
                        <div style={{ fontWeight: 650 }}>{acc.label}</div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>{acc.siteOrigin}</div>
                      </div>
                      {acc.hasPasskey && <span className="badge badge-cyan mono">PASSKEY</span>}
                    </div>
                    <div className="mono" style={{ fontSize: 12, color: 'var(--ink-2)', display: 'flex', justifyContent: 'space-between' }}>
                      <span>账号：{acc.usernameMasked}</span>
                      <span>{acc.hasTotp ? 'TOTP 已托管' : '未配置 TOTP'}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        disabled={busyAction || !isRunning}
                        className="btn btn-sm btn-cta"
                        style={{ flex: 1 }}
                        onClick={() => void handleAutofill(acc)}
                      >
                        {isRunning ? '主进程零明文自动填充' : '请先启动设备后代填'}
                      </button>
                      <button
                        type="button"
                        disabled={busyAction}
                        className="btn btn-sm btn-danger"
                        onClick={async () => {
                          await cloudApi.deleteAccount(acc.id);
                          pushToast('info', '已删除该账号凭据');
                          await refreshCloudData();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </>
          )}
        </div>

        <div
          className="mono"
          style={{
            padding: '9px 20px',
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--ink-3)',
          }}
        >
          <span>↑↓ 快速切店 · ESC 关闭</span>
          <span>ID: {profile.id.slice(0, 8)}</span>
        </div>
      </div>
    </div>
  );
}
