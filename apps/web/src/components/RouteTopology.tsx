import { useState } from 'react';
import type { CloudProxy, ProfileHealthCheckReport, ProfileProxyStatus, Uuid } from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { BrandTip } from './BrandTip.js';

export interface DualLayerRouteProps {
  proxies: CloudProxy[];
  proxyId?: Uuid;
  proxyUpstreamIds: Uuid[];
  backupProxyId?: Uuid;
  backupProxyUpstreamIds: Uuid[];
  failoverEnabled?: boolean;
  exitIp?: string;
  timezone?: string;
  proxyStatus?: ProfileProxyStatus;
  healthCheck?: ProfileHealthCheckReport;
  compact?: boolean;
}

const BUILTIN_LOCAL_PROXY_NODE: CloudProxy = {
  id: LOCAL_BACKUP_PROXY_ID,
  ownerType: 'personal',
  ownerId: 'builtin',
  label: '本地代理（内置）',
  protocol: 'http',
  host: '127.0.0.1',
  port: 0,
  provider: 'manual',
  tags: [],
  source: 'byo',
  hasSecret: false,
  secretVisible: false,
  createdAt: '',
  updatedAt: '',
};

function resolveProxyNode(proxies: CloudProxy[], id?: Uuid): CloudProxy | undefined {
  if (!id) return undefined;
  if (id === LOCAL_BACKUP_PROXY_ID) return BUILTIN_LOCAL_PROXY_NODE;
  return proxies.find((px) => px.id === id);
}

/**
 * 双层多跳代理拓扑图组件（前置代理链 + 主/备两层自动切换）。
 * compact=true 用于设备卡片高密度预览；compact=false 用于检查器与编辑器完整电路视图。
 */
export function DualLayerRouteDiagram({
  proxies,
  proxyId,
  proxyUpstreamIds,
  backupProxyId,
  backupProxyUpstreamIds,
  failoverEnabled = true,
  exitIp,
  timezone,
  proxyStatus,
  healthCheck,
  compact = false,
}: DualLayerRouteProps) {
  const primaryExit = resolveProxyNode(proxies, proxyId);
  const backupExit = resolveProxyNode(proxies, backupProxyId);
  const primaryUpstreams = proxyUpstreamIds
    .map((id) => resolveProxyNode(proxies, id))
    .filter((px): px is CloudProxy => Boolean(px));
  const backupUpstreams = backupProxyUpstreamIds
    .map((id) => resolveProxyNode(proxies, id))
    .filter((px): px is CloudProxy => Boolean(px));

  const isBackupActive =
    proxyStatus?.active === 'backup' ||
    proxyStatus?.active === 'partial-backup' ||
    (proxyStatus?.switchedHostCount ?? 0) > 0;
  const hasBackupLayer = Boolean(backupExit);

  return (
    <div className={`route-matrix${compact ? ' compact' : ''}`}>
      {/* Layer 1: Primary Track */}
      <div className={`route-rail${!isBackupActive ? ' rail-active' : ' rail-muted'}`}>
        <div className="route-rail-head">
          <span className="route-layer-tag tag-primary mono">L1 主链</span>
          <div className="route-hops" style={{ minWidth: 0, flex: 1 }}>
            {!compact && <span className="route-node node-local mono">本机</span>}
            {primaryUpstreams.length > 0 &&
              (compact ? (
                <>
                  <BrandTip
                    title={`主链前置代理（${primaryUpstreams.length} 跳）`}
                    desc={primaryUpstreams.map((u, idx) => `#${idx + 1} ${u.label} (${u.host}:${u.port})`).join(' → ')}
                    placement="top"
                  >
                    <span className="route-node node-upstream mono" style={{ flexShrink: 0 }}>
                      前置×{primaryUpstreams.length}
                    </span>
                  </BrandTip>
                  <span className="route-arrow">➔</span>
                </>
              ) : (
                primaryUpstreams.map((u, idx) => (
                  <span key={u.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <span className="route-arrow">➔</span>
                    <BrandTip
                      title={`前置节点 #${idx + 1} · ${u.label}`}
                      desc={`${u.protocol.toUpperCase()} · ${u.host}:${u.port}`}
                      placement="top"
                    >
                      <span className="route-node node-upstream">
                        <span className="mono" style={{ opacity: 0.72, marginRight: 3 }}>前{idx + 1}</span>
                        {u.label}
                      </span>
                    </BrandTip>
                  </span>
                ))
              ))}
            {!compact && <span className="route-arrow">➔</span>}
            <BrandTip
              title={primaryExit ? `主出口 · ${primaryExit.label}` : '宿主机直连'}
              desc={
                primaryExit
                  ? `${primaryExit.protocol.toUpperCase()} · ${primaryExit.host}:${primaryExit.port}${primaryExit.lastHealth?.exitIp ? ` · 出口 ${primaryExit.lastHealth.exitIp}` : ''}`
                  : '未绑定主代理，流量经本机直接出网'
              }
              placement="top"
            >
              <span
                className="route-node node-exit-primary"
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}
              >
                {primaryExit ? primaryExit.label : '宿主机直连'}
              </span>
            </BrandTip>
            {healthCheck?.primary && (
              <span
                className="route-state-chip mono"
                style={{
                  flexShrink: 0,
                  marginLeft: 'auto',
                  color: healthCheck.primary.reachable ? 'var(--ok)' : 'var(--danger)',
                  borderColor: healthCheck.primary.reachable
                    ? 'rgba(34, 197, 94, 0.35)'
                    : 'rgba(244, 63, 94, 0.45)',
                }}
              >
                {healthCheck.primary.reachable
                  ? `✓ ${healthCheck.primary.latencyMs ?? '—'}ms`
                  : '✕ 不通'}
              </span>
            )}
          </div>
        </div>
        {!compact && (
          <div className="route-rail-meta mono">
            <span>
              {primaryExit
                ? `${primaryExit.protocol.toUpperCase()} · ${primaryExit.host}:${primaryExit.port}`
                : 'DIRECT'}
            </span>
            <span>
              {primaryUpstreams.length > 0 ? `共 ${primaryUpstreams.length + 1} 跳隧道` : '单跳出口'}
            </span>
          </div>
        )}
      </div>

      {/* Layer 2: Backup Failover Track */}
      <div
        className={`route-rail${
          isBackupActive ? ' rail-failover' : hasBackupLayer && failoverEnabled ? ' rail-standby' : ' rail-empty'
        }`}
      >
        <div className="route-rail-head">
          <span
            className={`route-layer-tag mono ${
              isBackupActive ? 'tag-warn' : hasBackupLayer && failoverEnabled ? 'tag-standby' : 'tag-muted'
            }`}
          >
            L2 备链
          </span>
          {hasBackupLayer && backupExit ? (
            <div className="route-hops" style={{ minWidth: 0, flex: 1 }}>
              {!compact && <span className="route-node node-local mono">本机</span>}
              {backupUpstreams.length > 0 &&
                (compact ? (
                  <>
                    <span className="route-node node-upstream mono" style={{ flexShrink: 0 }}>备前×{backupUpstreams.length}</span>
                    <span className="route-arrow arrow-amber">➔</span>
                  </>
                ) : (
                  backupUpstreams.map((u, idx) => (
                    <span key={u.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className="route-arrow arrow-amber">➔</span>
                      <span className="route-node node-upstream">
                        <span className="mono" style={{ opacity: 0.72, marginRight: 3 }}>前{idx + 1}</span>
                        {u.label}
                      </span>
                    </span>
                  ))
                ))}
              {!compact && <span className="route-arrow arrow-amber">➔</span>}
              <span
                className="route-node node-exit-backup"
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}
              >
                {backupExit.label}
              </span>
              {(!compact || !healthCheck?.backup) && (
                <span className="route-state-chip mono" style={{ flexShrink: 0, marginLeft: 'auto' }}>
                  {isBackupActive ? '接管中' : failoverEnabled ? '热备' : '已停用'}
                </span>
              )}
              {healthCheck?.backup && (
                <span
                  className="route-state-chip mono"
                  style={{
                    flexShrink: 0,
                    marginLeft: compact ? 'auto' : undefined,
                    color: healthCheck.backup.reachable ? 'var(--ok)' : 'var(--danger)',
                    borderColor: healthCheck.backup.reachable
                      ? 'rgba(34, 197, 94, 0.35)'
                      : 'rgba(244, 63, 94, 0.45)',
                  }}
                >
                  {healthCheck.backup.reachable
                    ? `✓ ${healthCheck.backup.latencyMs ?? '—'}ms`
                    : '✕ 不通'}
                </span>
              )}
            </div>
          ) : (
            <div className="route-hops" style={{ color: 'var(--ink-3)', fontSize: 11 }}>
              <span>未配置热备链路</span>
            </div>
          )}
        </div>
      </div>

      {/* Footer Telemetry Row for Compact Cards */}
      {compact && (
        <div className="route-footer mono">
          <span>
            出口：{exitIp ?? healthCheck?.primary?.exitIp ?? primaryExit?.lastHealth?.exitIp ?? primaryExit?.host ?? '宿主机直连'}
          </span>
          <span
            style={
              healthCheck?.geoAlignment.status === 'mismatch'
                ? { color: 'var(--danger)', fontWeight: 600 }
                : undefined
            }
          >
            {healthCheck?.geoAlignment.status === 'mismatch'
              ? `时区偏差 · ${timezone ?? ''}`
              : (timezone ?? '')}
          </span>
        </div>
      )}
    </div>
  );
}

interface HopListEditorProps {
  label: string;
  hops: Uuid[];
  proxies: CloudProxy[];
  excludeIds: string[];
  onChange: (next: Uuid[]) => void;
}

function HopListEditor({ label, hops, proxies, excludeIds, onChange }: HopListEditorProps) {
  const [candidate, setCandidate] = useState('');
  const excluded = new Set([...excludeIds, ...hops]);
  const available = proxies.filter((px) => !excluded.has(px.id));

  const move = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= hops.length) return;
    const next = [...hops];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item!);
    onChange(next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: 'var(--ink-3)' }}>
        <span>{label}（按流量顺序：入口前置 → 出口前一跳）</span>
        <span className="mono">{hops.length} / 7 跳</span>
      </div>

      {hops.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {hops.map((id, idx) => {
            const px = resolveProxyNode(proxies, id);
            return (
              <div
                key={id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '5px 8px',
                  borderRadius: 8,
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 12,
                }}
              >
                <span className="badge badge-cyan mono" style={{ padding: '1px 6px', fontSize: 10 }}>
                  前{idx + 1}
                </span>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {px ? `${px.label} (${px.protocol.toUpperCase()} · ${px.host}:${px.port})` : id.slice(0, 8)}
                </span>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button type="button" className="btn btn-sm" style={{ padding: '2px 6px' }} disabled={idx === 0} onClick={() => move(idx, -1)}>
                    ↑
                  </button>
                  <button type="button" className="btn btn-sm" style={{ padding: '2px 6px' }} disabled={idx === hops.length - 1} onClick={() => move(idx, 1)}>
                    ↓
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    style={{ padding: '2px 6px' }}
                    onClick={() => onChange(hops.filter((h) => h !== id))}
                  >
                    移除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hops.length < 7 && (
        <div style={{ display: 'flex', gap: 6 }}>
          <select
            className="input-field"
            style={{ padding: '6px 9px', fontSize: 12 }}
            value={candidate}
            onChange={(e) => setCandidate(e.target.value)}
            disabled={available.length === 0}
          >
            <option value="">
              {available.length === 0 ? '暂无可选前置节点（先到代理管理添加）' : '＋ 选择前置中转节点…'}
            </option>
            {available.map((px) => (
              <option key={px.id} value={px.id}>
                {px.label} ({px.protocol.toUpperCase()} · {px.host}:{px.port})
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!candidate}
            className="btn btn-sm btn-cyan"
            onClick={() => {
              if (!candidate) return;
              onChange([...hops, candidate]);
              setCandidate('');
            }}
          >
            加入前置链
          </button>
        </div>
      )}
    </div>
  );
}

export interface DualLayerChainEditorProps {
  proxies: CloudProxy[];
  proxyId: string;
  proxyUpstreamIds: Uuid[];
  backupProxyId: string;
  backupProxyUpstreamIds: Uuid[];
  failoverEnabled: boolean;
  onChangeProxyId: (id: string) => void;
  onChangeProxyUpstreamIds: (ids: Uuid[]) => void;
  onChangeBackupProxyId: (id: string) => void;
  onChangeBackupProxyUpstreamIds: (ids: Uuid[]) => void;
  onChangeFailoverEnabled: (enabled: boolean) => void;
}

/**
 * 交互式双层多跳代理编辑器（供创建自定义设备 & 编辑设备共同复用）。
 * 实时展示 L1 主链 + L2 备链可视化拓扑，清晰区分「前置中转」与「出口落地」。
 */
export function DualLayerChainEditor({
  proxies,
  proxyId,
  proxyUpstreamIds,
  backupProxyId,
  backupProxyUpstreamIds,
  failoverEnabled,
  onChangeProxyId,
  onChangeProxyUpstreamIds,
  onChangeBackupProxyId,
  onChangeBackupProxyUpstreamIds,
  onChangeFailoverEnabled,
}: DualLayerChainEditorProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Live Visual Preview */}
      <DualLayerRouteDiagram
        proxies={proxies}
        proxyId={proxyId || undefined}
        proxyUpstreamIds={proxyId ? proxyUpstreamIds : []}
        backupProxyId={backupProxyId || undefined}
        backupProxyUpstreamIds={backupProxyId ? backupProxyUpstreamIds : []}
        failoverEnabled={failoverEnabled}
      />

      {/* Layer 1: Primary Proxy + Upstreams */}
      <div className="layer-editor-card layer-primary">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="route-layer-tag tag-primary mono">L1 主链路</span>
            <strong style={{ fontSize: 13 }}>默认全流量通道</strong>
          </div>
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
            前置中转 ➔ 主出口落地
          </span>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>主出口节点（决定目标网站看到的真实出口 IP）</span>
          <select
            className="input-field"
            value={proxyId}
            onChange={(e) => {
              const next = e.target.value;
              onChangeProxyId(next);
              if (next) {
                onChangeProxyUpstreamIds(proxyUpstreamIds.filter((id) => id !== next));
                if (backupProxyId === next) onChangeBackupProxyId('');
              } else {
                onChangeProxyUpstreamIds([]);
              }
            }}
          >
            <option value="">宿主机直连（不走代理）</option>
            {proxies.map((px) => (
              <option key={px.id} value={px.id}>
                {px.label} ({px.protocol.toUpperCase()} · {px.host}:{px.port}
                {px.lastHealth?.latencyMs !== undefined ? ` · ${px.lastHealth.latencyMs}ms` : ''})
              </option>
            ))}
          </select>
        </label>

        {proxyId && (
          <HopListEditor
            label="主链路前置代理"
            hops={proxyUpstreamIds}
            proxies={proxies}
            excludeIds={[proxyId]}
            onChange={onChangeProxyUpstreamIds}
          />
        )}
      </div>

      {/* Layer 2: Backup Proxy + Upstreams + Failover */}
      <div className="layer-editor-card layer-backup">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="route-layer-tag tag-standby mono">L2 备链路</span>
            <strong style={{ fontSize: 13 }}>第二层自动热备 / 故障接管</strong>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={failoverEnabled}
              onChange={(e) => onChangeFailoverEnabled(e.target.checked)}
            />
            <span>主链异常自动切入第二层（零静默直连）</span>
          </label>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>备用出口节点（主链路不可达或指定资源域名自动切换）</span>
          <select
            className="input-field"
            value={backupProxyId}
            onChange={(e) => {
              const next = e.target.value;
              onChangeBackupProxyId(next);
              if (next) {
                onChangeBackupProxyUpstreamIds(backupProxyUpstreamIds.filter((id) => id !== next));
              } else {
                onChangeBackupProxyUpstreamIds([]);
              }
            }}
          >
            <option value="">暂不配置第二层备用出口</option>
            {proxies
              .filter((px) => px.id !== proxyId)
              .map((px) => (
                <option key={px.id} value={px.id}>
                  {px.label} ({px.protocol.toUpperCase()} · {px.host}:{px.port}
                  {px.lastHealth?.latencyMs !== undefined ? ` · ${px.lastHealth.latencyMs}ms` : ''})
                </option>
              ))}
          </select>
        </label>

        {backupProxyId && (
          <HopListEditor
            label="备链路前置代理"
            hops={backupProxyUpstreamIds}
            proxies={proxies}
            excludeIds={[backupProxyId]}
            onChange={onChangeBackupProxyUpstreamIds}
          />
        )}
      </div>
    </div>
  );
}
