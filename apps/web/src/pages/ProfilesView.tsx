import { useState } from 'react';
import type { CloudProfile, LaunchTelemetryStage, ProfileHealthCheckReport } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { getLocalBridge } from '../lib/bridge.js';
import { dnaColorsFromSeed, formatSeedCode } from '../lib/fingerprint-helper.js';
import { BRAND, brandKernelLabel, brandShellLabel } from '../lib/brand.js';
import { MigrationBanner } from '../components/CreateModals.js';
import { BrandLogo, PlatformChip } from '../components/BrandMark.js';
import { BrandTip, BrandTipBanner } from '../components/BrandTip.js';
import { DualLayerRouteDiagram } from '../components/RouteTopology.js';

interface ProfilesViewProps {
  onLaunch: (profile: CloudProfile) => void;
  onStop: (profileId: string) => void;
  onFocus: (profileId: string) => void;
  onForceTakeover: (profileId: string) => void;
  onOpenCreate: () => void;
  onOpenPurchase: () => void;
  onOpenGroups: () => void;
}

const LAUNCH_STAGES: ReadonlyArray<{ key: LaunchTelemetryStage; label: string }> = [
  { key: 'fingerprint-audit', label: '01 指纹自洽审计' },
  { key: 'lease-and-state', label: '02 租约 & 登录态比对' },
  { key: 'proxy-gate', label: '03 出口探测 & 地理对齐' },
  { key: 'kernel-start', label: '04 签发令牌拉起内核' },
];

export function ProfilesView({
  onLaunch,
  onStop,
  onFocus,
  onForceTakeover,
  onOpenCreate,
  onOpenPurchase,
  onOpenGroups,
}: ProfilesViewProps) {
  const [selectedGroupId, setSelectedGroupId] = useState<string>('');
  const [localSearch, setLocalSearch] = useState('');
  const [checkErrors, setCheckErrors] = useState<Record<string, string>>({});
  const {
    profiles,
    proxies,
    groups,
    leases,
    capabilities,
    runtimeByProfile,
    healthCheckByProfile,
    checkingProfileIds,
    batchHealthCheck,
    checkProfileHealth,
    checkProfilesHealthBatch,
    cancelBatchHealthCheck,
    clearBatchHealthSummary,
    layout,
    setLayout,
    filter,
    setFilter,
    searchQuery,
    selectedProfileId,
    selectProfile,
    loadingData,
    loadError,
    refreshCloudData,
    tokens,
    pushToast,
  } = useConsoleStore();

  const currentUserId = tokens?.session.user.id;
  const currentDeviceId = capabilities?.deviceId;

  const isLockedByOther = (p: CloudProfile): boolean => {
    if (!p.lease || p.lease.status !== 'active') return false;
    if (p.lease.holderUserId !== currentUserId) return true;
    if (currentDeviceId && p.lease.holderDeviceId !== currentDeviceId) return true;
    return false;
  };

  const isProfileWarn = (p: CloudProfile): boolean => {
    const rt = runtimeByProfile[p.id];
    const hc = healthCheckByProfile[p.id];
    const failover = Boolean(
      rt?.proxyStatus?.active === 'backup' ||
        rt?.proxyStatus?.active === 'partial-backup' ||
        (rt?.proxyStatus?.switchedHostCount ?? 0) > 0,
    );
    const healthAlert = hc?.status === 'degraded' || hc?.status === 'unhealthy';
    return failover || rt?.status === 'error' || Boolean(rt?.configOutdated) || healthAlert;
  };

  const filtered = profiles.filter((p) => {
    const rt = runtimeByProfile[p.id];
    if (selectedGroupId && p.groupId !== selectedGroupId) return false;
    const q = (localSearch || searchQuery).trim().toLowerCase();
    if (q) {
      const proxy = proxies.find((px) => px.id === p.proxyId);
      const hay = `${p.name} ${p.platformTag ?? ''} ${p.fingerprint.timezone} ${proxy?.label ?? ''} ${proxy?.host ?? ''} ${rt?.exitIp ?? ''} ${proxy?.lastHealth?.exitIp ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filter === 'running') return rt?.status === 'running' || rt?.status === 'launching';
    if (filter === 'locked') return isLockedByOther(p);
    if (filter === 'warn') return isProfileWarn(p);
    return true;
  });

  const warnCount = profiles.filter((p) => !p.deletedAt && isProfileWarn(p)).length;
  const checkableProfiles = filtered.filter((p) => !p.deletedAt);
  const bridgeReady = Boolean(capabilities || getLocalBridge());

  const runningCount = Object.values(runtimeByProfile).filter((r) => r.status === 'running').length;
  const failoverCount = Object.values(runtimeByProfile).filter(
    (r) =>
      r.proxyStatus?.active === 'backup' ||
      r.proxyStatus?.active === 'partial-backup' ||
      (r.proxyStatus?.switchedHostCount ?? 0) > 0,
  ).length;

  const renderStatusBadge = (p: CloudProfile) => {
    const rt = runtimeByProfile[p.id];
    if (rt?.status === 'running') {
      const failover =
        rt.proxyStatus?.active === 'backup' ||
        rt.proxyStatus?.active === 'partial-backup' ||
        (rt.proxyStatus?.switchedHostCount ?? 0) > 0;
      return (
        <span className={`badge mono ${failover ? 'badge-warn' : 'badge-cyan'}`}>
          <span className={`led ${failover ? 'led-amber' : 'led-cyan'}`} />
          {failover ? '备用分流中' : '运行中'}
        </span>
      );
    }
    if (rt?.status === 'launching') {
      return <span className="badge badge-cyan mono">闸门校验中…</span>;
    }
    if (rt?.status === 'error') {
      return <span className="badge badge-danger mono">启动受阻</span>;
    }
    if (isLockedByOther(p) && p.lease) {
      return <span className="badge badge-muted">🔒 {p.lease.holderDisplayName} 运行中</span>;
    }
    if (p.deletedAt) {
      return <span className="badge badge-danger">回收站</span>;
    }
    return <span className="badge badge-muted mono">待命</span>;
  };

  const renderActions = (p: CloudProfile) => {
    const rt = runtimeByProfile[p.id];
    const isChecking = Boolean(checkingProfileIds[p.id]);
    const checkBtn = !p.deletedAt ? (
      <button
        type="button"
        className="btn btn-sm"
        disabled={isChecking || rt?.status === 'launching'}
        title={
          bridgeReady
            ? '检测 L1/L2 多跳代理连通性、时区对齐与指纹自洽'
            : '纯网页模式无法执行本地出口实测，请在客户端内使用'
        }
        onClick={(e) => {
          e.stopPropagation();
          setCheckErrors((prev) => {
            const next = { ...prev };
            delete next[p.id];
            return next;
          });
          if (!bridgeReady) {
            setCheckErrors((prev) => ({
              ...prev,
              [p.id]: `纯网页模式无法本地实测，请在${BRAND.browserNameZh}客户端内打开`,
            }));
            return;
          }
          void checkProfileHealth(p.id).catch((err) => {
            setCheckErrors((prev) => ({ ...prev, [p.id]: formatError(err) }));
          });
        }}
      >
        {isChecking ? '检测中…' : healthCheckByProfile[p.id] ? '重测' : '检测'}
      </button>
    ) : null;

    if (p.deletedAt) {
      return (
        <button
          type="button"
          className="btn btn-sm btn-cyan"
          onClick={async (e) => {
            e.stopPropagation();
            try {
              await cloudApi.restoreProfile(p.id);
              pushToast('ok', `已恢复「${p.name}」`);
              await refreshCloudData();
            } catch (err) {
              pushToast('error', formatError(err));
            }
          }}
        >
          恢复环境
        </button>
      );
    }
    if (rt?.status === 'running') {
      return (
        <>
          {checkBtn}
          <button
            type="button"
            className="btn btn-sm btn-cyan"
            onClick={(e) => {
              e.stopPropagation();
              onFocus(p.id);
            }}
          >
            聚焦窗口
          </button>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={(e) => {
              e.stopPropagation();
              onStop(p.id);
            }}
          >
            停止
          </button>
        </>
      );
    }
    if (rt?.status === 'launching') {
      return (
        <button type="button" disabled className="btn btn-sm">
          拉起中…
        </button>
      );
    }
    if (isLockedByOther(p)) {
      return (
        <>
          {checkBtn}
          <button
            type="button"
            className="btn btn-sm btn-warn"
            onClick={(e) => {
              e.stopPropagation();
              onForceTakeover(p.id);
            }}
          >
            强行接管
          </button>
        </>
      );
    }
    return (
      <>
        {checkBtn}
        <button
          type="button"
          className="btn btn-sm btn-cta"
          onClick={(e) => {
            e.stopPropagation();
            onLaunch(p);
          }}
        >
          启动设备
        </button>
      </>
    );
  };

  const renderHealthStrip = (profileId: string, hc: ProfileHealthCheckReport | undefined) => {
    const inlineErr = checkErrors[profileId];
    if (inlineErr) {
      return (
        <div
          style={{
            padding: '7px 10px',
            borderRadius: 8,
            border: '1px solid rgba(244,63,94,0.38)',
            background: 'var(--danger-soft)',
            color: 'var(--danger)',
            fontSize: 11.5,
            lineHeight: 1.45,
            wordBreak: 'break-word',
          }}
        >
          ✕ {inlineErr}
        </div>
      );
    }
    if (!hc) return null;
    if (hc.status === 'healthy') {
      const ms = hc.primary?.latencyMs;
      const ip = hc.primary?.exitIp;
      const loc = [hc.primary?.geo?.country, hc.primary?.geo?.city].filter(Boolean).join(' · ');
      return (
        <div
          className="mono"
          style={{
            padding: '7px 10px',
            borderRadius: 8,
            border: '1px solid rgba(16,185,129,0.28)',
            background: 'var(--ok-soft)',
            color: 'var(--ok)',
            fontSize: 11.5,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span>
            ✓ {ip ? `出口 ${ip}` : '线路正常'}
            {loc ? ` · ${loc}` : ''}
          </span>
          {ms !== undefined && <strong>{ms} ms</strong>}
        </div>
      );
    }
    const isErr = hc.status === 'unhealthy';
    const borderColor = isErr ? 'rgba(244,63,94,0.42)' : 'rgba(245,158,11,0.42)';
    const bg = isErr ? 'var(--danger-soft)' : 'var(--warn-soft)';
    const color = isErr ? 'var(--danger)' : 'var(--warn)';
    const icon = isErr ? '✕' : '!';
    return (
      <div
        title={hc.summary}
        style={{
          padding: '7px 10px',
          borderRadius: 8,
          border: `1px solid ${borderColor}`,
          background: bg,
          color,
          fontSize: 11.5,
          lineHeight: 1.45,
          wordBreak: 'break-word',
        }}
      >
        {icon} {hc.summary}
      </div>
    );
  };

  const renderLaunchTelemetry = (p: CloudProfile) => {
    const rt = runtimeByProfile[p.id];
    if (!rt || (rt.status !== 'launching' && rt.status !== 'error')) return null;
    const currentIdx = LAUNCH_STAGES.findIndex((s) => s.key === rt.stage);
    return (
      <div
        className="mono"
        style={{
          padding: 10,
          borderRadius: 10,
          border: `1px solid ${rt.status === 'error' ? 'rgba(244,63,94,0.45)' : 'rgba(56,189,248,0.34)'}`,
          background: rt.status === 'error' ? 'var(--danger-soft)' : 'var(--cyan-soft)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          fontSize: 11,
        }}
      >
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
          {LAUNCH_STAGES.map((stage, idx) => {
            let color = 'var(--ink-3)';
            let mark = '○';
            if (rt.status === 'error' && idx === currentIdx) {
              color = 'var(--danger)';
              mark = '✕';
            } else if (currentIdx > idx) {
              color = 'var(--ok)';
              mark = '✓';
            } else if (currentIdx === idx) {
              color = 'var(--cyan)';
              mark = '◌';
            }
            return (
              <div key={stage.key} style={{ color }}>
                {mark} {stage.label}
              </div>
            );
          })}
        </div>
        {rt.detail && (
          <div style={{ color: rt.status === 'error' ? 'var(--danger)' : 'var(--ink-2)', paddingTop: 4, borderTop: '1px solid var(--border-subtle)' }}>
            {rt.detail}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="content-wrap">
      <MigrationBanner />
      {!capabilities && (
        <BrandTipBanner
          storageKey="juejie_tip_console_web_only_v1"
          badge="纯网页模式"
          text={`当前未连接本地引擎，可管理资产与团队租约；如需拉起隔离设备或执行多跳出口实测，请在${BRAND.browserNameZh}中打开。`}
        />
      )}

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 750, letterSpacing: '-0.02em' }}>
          设备管理
        </h1>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {batchHealthCheck?.running ? (
            <button
              type="button"
              className="btn btn-warn"
              onClick={() => cancelBatchHealthCheck()}
            >
              取消检测 ({batchHealthCheck.done}/{batchHealthCheck.total})
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={filter === 'trash' || checkableProfiles.length === 0}
              title={
                bridgeReady
                  ? '批量检测当前列表全部设备的 L1/L2 多跳代理、出口时区对齐与指纹自洽'
                  : '纯网页模式无法执行本地出口实测，请在客户端内使用'
              }
              onClick={() => void checkProfilesHealthBatch(checkableProfiles.map((p) => p.id))}
            >
              一键检测
            </button>
          )}
          <button type="button" className="btn" onClick={onOpenGroups}>
            分组 ({groups.length})
          </button>
          <button type="button" className="btn" onClick={() => void refreshCloudData()}>
            刷新
          </button>
          <button type="button" className="btn btn-cyan" onClick={onOpenCreate}>
            ＋ 自定义设备
          </button>
          <button type="button" className="btn btn-cta" onClick={onOpenPurchase}>
            ＋ 购买设备
          </button>
        </div>
      </div>

      {batchHealthCheck && (
        <div
          role="status"
          className="surface-card"
          style={{
            padding: '9px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            borderColor: batchHealthCheck.running
              ? 'rgba(56,189,248,0.4)'
              : batchHealthCheck.unhealthy > 0 || batchHealthCheck.failed > 0
                ? 'rgba(244,63,94,0.4)'
                : batchHealthCheck.degraded > 0
                  ? 'rgba(245,158,11,0.4)'
                  : 'rgba(34,197,94,0.38)',
          }}
        >
          <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <span style={{ fontWeight: 700 }}>
              {batchHealthCheck.running
                ? `一键检测进行中 ${batchHealthCheck.done} / ${batchHealthCheck.total}`
                : batchHealthCheck.cancelled
                  ? `一键检测已取消（已完成 ${batchHealthCheck.done}/${batchHealthCheck.total}）`
                  : `一键检测完成（共 ${batchHealthCheck.total} 台）`}
            </span>
            {batchHealthCheck.healthy > 0 && (
              <span className="badge badge-ok">正常 {batchHealthCheck.healthy}</span>
            )}
            {batchHealthCheck.degraded > 0 && (
              <span className="badge badge-warn">告警 {batchHealthCheck.degraded}</span>
            )}
            {batchHealthCheck.unhealthy > 0 && (
              <span className="badge badge-danger">异常 {batchHealthCheck.unhealthy}</span>
            )}
            {batchHealthCheck.failed > 0 && (
              <span className="badge badge-danger">调用失败 {batchHealthCheck.failed}</span>
            )}
          </div>
          {!batchHealthCheck.running && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {(batchHealthCheck.degraded > 0 || batchHealthCheck.unhealthy > 0) && (
                <button
                  type="button"
                  className="btn btn-sm btn-warn"
                  onClick={() => setFilter(filter === 'warn' ? 'all' : 'warn')}
                >
                  {filter === 'warn' ? '查看全部设备' : '仅看异常/告警'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                aria-label="关闭检测汇总"
                onClick={() => clearBatchHealthSummary()}
              >
                关闭
              </button>
            </div>
          )}
        </div>
      )}

      {/* Compact Telemetry KPI Strip */}
      <div className="kpi-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <div className="surface-card kpi-card" style={{ ['--kpi-accent' as string]: 'var(--cyan)', padding: '12px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>本机运行设备</span>
            <BrandTip title="内核级独立隔离" desc={`每台店铺设备均由独立${BRAND.kernelNameZh}进程与专属目录隔离运行，互不串号。`} placement="bottom">
              <span className="mono" style={{ fontSize: 10, color: 'var(--ink-3)', cursor: 'help' }}>ⓘ</span>
            </BrandTip>
          </div>
          <div className="mono" style={{ fontSize: 20, fontWeight: 750, color: 'var(--cyan)', marginTop: 4 }}>
            {loadingData && profiles.length === 0 ? '—' : `${runningCount} / ${profiles.length}`}
          </div>
        </div>
        <div className="surface-card kpi-card" style={{ ['--kpi-accent' as string]: 'var(--indigo)', padding: '12px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端活跃租约</span>
            <BrandTip title="原子互斥防双开" desc="任意设备启动时由云端自动加锁，团队协作时自动阻断跨电脑双开风险。" placement="bottom">
              <span className="mono" style={{ fontSize: 10, color: 'var(--ink-3)', cursor: 'help' }}>ⓘ</span>
            </BrandTip>
          </div>
          <div className="mono" style={{ fontSize: 20, fontWeight: 750, color: 'var(--indigo)', marginTop: 4 }}>
            {loadingData && profiles.length === 0 ? '—' : `${leases.length} 台`}
          </div>
        </div>
        <div className="surface-card kpi-card" style={{ ['--kpi-accent' as string]: failoverCount > 0 ? 'var(--warn)' : 'var(--ok)', padding: '12px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>代理链路资产</span>
            <BrandTip title="多跳链与零静默直连" desc="支持最多 8 跳前置隧道与主备自动故障切换，主链异常绝不回落本机真实 IP。" placement="bottom">
              <span className="mono" style={{ fontSize: 10, color: 'var(--ink-3)', cursor: 'help' }}>ⓘ</span>
            </BrandTip>
          </div>
          <div
            className="mono"
            style={{
              fontSize: 20,
              fontWeight: 750,
              color: failoverCount > 0 ? 'var(--warn)' : 'var(--ok)',
              marginTop: 4,
            }}
          >
            {failoverCount > 0 ? `${failoverCount} 台备链分流` : `${proxies.length} 条可用`}
          </div>
        </div>
      </div>

      {/* Filter Pills + Search + Layout Switcher */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="search"
            value={localSearch}
            onChange={(e) => setLocalSearch(e.target.value)}
            placeholder="搜索设备名、平台、代理或出口 IP…"
            style={{
              height: 30,
              padding: '0 10px',
              borderRadius: 8,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-surface)',
              color: 'var(--ink-1)',
              fontSize: 12,
              minWidth: 200,
            }}
          />
          {(
            [
              ['all', '全部设备'],
              ['running', '本机运行中'],
              ['warn', warnCount > 0 ? `线路/配置提醒 (${warnCount})` : '线路/配置提醒'],
              ['locked', '他人占用中'],
              ['trash', '回收站'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`btn btn-sm${filter === key ? ' btn-cyan' : ''}`}
              onClick={() => {
                const needReload = (key === 'trash') !== (filter === 'trash');
                setFilter(key);
                if (needReload) void refreshCloudData();
              }}
            >
              {label}
            </button>
          ))}
          {groups.length > 0 && (
            <select
              aria-label="按分组筛选"
              className="btn btn-sm"
              value={selectedGroupId}
              onChange={(e) => setSelectedGroupId(e.target.value)}
            >
              <option value="">全部分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          )}
        </div>

        <div
          style={{
            display: 'inline-flex',
            padding: 3,
            borderRadius: 9,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-surface)',
          }}
        >
          <button
            type="button"
            className="btn-sm"
            style={{
              border: 0,
              background: layout === 'card' ? 'var(--cyan-soft)' : 'transparent',
              color: layout === 'card' ? 'var(--cyan)' : 'var(--ink-3)',
              fontWeight: 600,
            }}
            onClick={() => setLayout('card')}
          >
            卡片视图
          </button>
          <button
            type="button"
            className="btn-sm"
            style={{
              border: 0,
              background: layout === 'table' ? 'var(--cyan-soft)' : 'transparent',
              color: layout === 'table' ? 'var(--cyan)' : 'var(--ink-3)',
              fontWeight: 600,
            }}
            onClick={() => setLayout('table')}
          >
            列表视图
          </button>
        </div>
      </div>

      {/* Error / Loading / Empty / Data */}
      {loadError ? (
        <div role="alert" className="surface-card error" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontWeight: 700, color: 'var(--danger)' }}>云端资产加载失败</div>
          <div className="mono" style={{ fontSize: 12, color: 'var(--ink-2)' }}>{loadError}</div>
          <div>
            <button type="button" className="btn btn-cta" onClick={() => void refreshCloudData()}>
              重试加载
            </button>
          </div>
        </div>
      ) : loadingData && profiles.length === 0 ? (
        <div role="status" className="surface-card" style={{ padding: 40, textAlign: 'center', color: 'var(--ink-3)' }}>
          正在安全同步云端店铺隔离设备与租约状态…
        </div>
      ) : filtered.length === 0 ? (
        <div className="surface-card" style={{ padding: 48, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
          <BrandLogo size={46} />
          <div style={{ fontSize: 15, fontWeight: 700 }}>
            {filter === 'trash' ? '回收站为空' : `尚未匹配到${BRAND.nameZh}隔离设备`}
          </div>
          <div style={{ fontSize: 12, color: 'var(--ink-3)', maxWidth: 420 }}>
            {filter === 'all' ? '你可以直接「购买设备」一键开通平台托管双跳专线，或创建「自定义设备」自由组合前置代理与主/备两层线路。' : '尝试切换筛选条件或清除搜索关键词。'}
          </div>
          {filter === 'all' && (
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button type="button" className="btn btn-cta" onClick={onOpenPurchase}>
                ＋ 购买平台设备
              </button>
              <button type="button" className="btn btn-cyan" onClick={onOpenCreate}>
                ＋ 创建自定义设备
              </button>
            </div>
          )}
        </div>
      ) : layout === 'card' ? (
        <div className="cards-grid">
          {filtered.map((p) => {
            const rt = runtimeByProfile[p.id];
            const hc = healthCheckByProfile[p.id];
            const isChecking = Boolean(checkingProfileIds[p.id]);
            const proxy = proxies.find((px) => px.id === p.proxyId);
            const group = groups.find((g) => g.id === p.groupId);
            const dna = dnaColorsFromSeed(p.fingerprint.seed);
            const stateClass =
              rt?.status === 'error' || hc?.status === 'unhealthy'
                ? ' error'
                : rt?.proxyStatus?.active === 'backup' ||
                    rt?.proxyStatus?.active === 'partial-backup' ||
                    rt?.configOutdated ||
                    hc?.status === 'degraded'
                  ? ' warn'
                  : rt?.status === 'running'
                    ? ' running'
                    : '';
            const selectedClass = selectedProfileId === p.id ? ' selected' : '';

            return (
              <article
                key={p.id}
                className={`surface-card${stateClass}${selectedClass}`}
                style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, cursor: 'pointer' }}
                onClick={() => selectProfile(p.id)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                    <BrandTip
                      title="确定性指纹 DNA"
                      desc={`Seed ${formatSeedCode(p.fingerprint.seed)} · ${p.fingerprint.platform} · 跨版本永不变脸`}
                      placement="top"
                    >
                      <span className="dna-strip">
                        {dna.map((c, i) => (
                          <span key={i} className="dna-bar" style={{ background: c }} />
                        ))}
                      </span>
                    </BrandTip>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 650, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.name}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                        <PlatformChip platformTag={p.platformTag} />
                        <span
                          className={`badge mono ${proxy?.source === 'managed' ? 'badge-cyan' : 'badge-muted'}`}
                          style={{ fontSize: 10, padding: '1px 6px' }}
                        >
                          {proxy?.source === 'managed' ? '平台设备' : '自定义设备'}
                        </span>
                        {group && (
                          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>· {group.name}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {(() => {
                      const ms = hc?.primary?.latencyMs ?? proxy?.lastHealth?.latencyMs;
                      if (ms === undefined) return null;
                      const color = ms < 180 ? 'var(--ok)' : ms < 450 ? 'var(--warn)' : 'var(--danger)';
                      const bg = ms < 180 ? 'var(--ok-soft)' : ms < 450 ? 'var(--warn-soft)' : 'var(--danger-soft)';
                      return (
                        <span
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: 999,
                            background: bg,
                            color,
                          }}
                        >
                          {ms} ms
                        </span>
                      );
                    })()}
                    {renderStatusBadge(p)}
                  </div>
                </div>

                {renderLaunchTelemetry(p)}
                {renderHealthStrip(p.id, hc)}

                {/* Dual-Layer Multi-Hop Proxy Topology (L1 Primary + L2 Backup) */}
                <DualLayerRouteDiagram
                  compact
                  proxies={proxies}
                  proxyId={p.proxyId}
                  proxyUpstreamIds={p.proxyUpstreamIds}
                  backupProxyId={p.backupProxyId}
                  backupProxyUpstreamIds={p.backupProxyUpstreamIds}
                  failoverEnabled={p.proxyFailover?.enabled !== false}
                  exitIp={rt?.exitIp}
                  timezone={p.fingerprint.timezone}
                  proxyStatus={rt?.proxyStatus}
                  healthCheck={hc}
                />

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 'auto', paddingTop: 2 }}>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span>{p.fingerprint.platform}</span>
                    {hc?.status === 'healthy' && (
                      <span style={{ color: 'var(--ok)' }}>· ✓ 体检正常</span>
                    )}
                    {rt?.configOutdated && (
                      <span className="badge badge-warn">配置待重启</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>{renderActions(p)}</div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="surface-card tactical-table-wrap">
          <table className="tactical-table">
            <thead>
              <tr>
                <th>设备与指纹 DNA</th>
                <th>状态 / 云端租约</th>
                <th>L1 主链 / L2 备链</th>
                <th>时区与指纹 Seed</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => {
                const hc = healthCheckByProfile[p.id];
                const isChecking = Boolean(checkingProfileIds[p.id]);
                const proxy = proxies.find((px) => px.id === p.proxyId);
                const backup = proxies.find((px) => px.id === p.backupProxyId);
                const dna = dnaColorsFromSeed(p.fingerprint.seed);
                return (
                  <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => selectProfile(p.id)}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                        <span className="dna-strip">
                          {dna.map((c, i) => (
                            <span key={i} className="dna-bar" style={{ background: c }} />
                          ))}
                        </span>
                        <div>
                          <div style={{ fontWeight: 600 }}>{p.name}</div>
                          <div style={{ marginTop: 3, display: 'flex', alignItems: 'center', gap: 5 }}>
                            <PlatformChip platformTag={p.platformTag} />
                            <span className="badge badge-muted mono" style={{ fontSize: 10, padding: '1px 5px' }}>
                              {proxy?.source === 'managed' ? '平台设备' : '自定义'}
                            </span>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                        {renderStatusBadge(p)}
                        {isChecking ? (
                          <span className="badge badge-cyan mono" style={{ fontSize: 10 }}>
                            体检中…
                          </span>
                        ) : hc ? (
                          <span
                            className={`badge mono ${
                              hc.status === 'healthy'
                                ? 'badge-ok'
                                : hc.status === 'degraded'
                                  ? 'badge-warn'
                                  : 'badge-danger'
                            }`}
                            style={{ fontSize: 10 }}
                            title={hc.summary}
                          >
                            {hc.status === 'healthy'
                              ? `✓ 正常${hc.primary?.latencyMs !== undefined ? ` · ${hc.primary.latencyMs}ms` : ''}`
                              : hc.status === 'degraded'
                                ? '! 存在告警'
                                : '✕ 体检异常'}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span className="route-layer-tag tag-primary">L1</span>
                        {p.proxyUpstreamIds.length > 0 && (
                          <span style={{ color: 'var(--indigo)' }}>前置×{p.proxyUpstreamIds.length} ➔</span>
                        )}
                        <span>{proxy ? proxy.label : '宿主机直连'}</span>
                        {hc?.primary && (
                          <span style={{ color: hc.primary.reachable ? 'var(--ok)' : 'var(--danger)', fontSize: 10.5 }}>
                            {hc.primary.reachable ? `✓ ${hc.primary.latencyMs ?? '—'}ms` : '✕ 不通'}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 4, color: 'var(--ink-3)' }}>
                        <span className={`route-layer-tag ${backup ? 'tag-standby' : 'tag-muted'}`}>L2</span>
                        {backup ? (
                          <>
                            <span>
                              {p.backupProxyUpstreamIds.length > 0 ? `前置×${p.backupProxyUpstreamIds.length} ➔ ` : ''}
                              {backup.label}
                            </span>
                            {hc?.backup && (
                              <span style={{ color: hc.backup.reachable ? 'var(--ok)' : 'var(--danger)', fontSize: 10.5 }}>
                                {hc.backup.reachable ? `✓ ${hc.backup.latencyMs ?? '—'}ms` : '✕ 不通'}
                              </span>
                            )}
                          </>
                        ) : (
                          <span>未配置热备</span>
                        )}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: 11, color: 'var(--ink-2)' }}>
                      <div>{p.fingerprint.timezone}</div>
                      <div style={{ color: 'var(--ink-3)' }}>{formatSeedCode(p.fingerprint.seed)}</div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>{renderActions(p)}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
