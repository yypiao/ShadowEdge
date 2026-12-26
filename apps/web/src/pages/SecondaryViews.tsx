import { useEffect, useState, type FormEvent } from 'react';
import type { ClashVergeNode, CloudProxy, OrganizationDirectory } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND } from '../lib/brand.js';

export function ProxiesView({
  onOpenCreate,
  onOpenEdit,
  onOpenPurchase,
}: {
  onOpenCreate: () => void;
  onOpenEdit: (proxy: CloudProxy) => void;
  onOpenPurchase: () => void;
}) {
  const { proxies, profiles, pushToast, refreshCloudData } = useConsoleStore();
  const [probingId, setProbingId] = useState<string>();
  const [syncingClashId, setSyncingClashId] = useState<string>();
  const [clashModalOpen, setClashModalOpen] = useState(false);
  const [clashNodes, setClashNodes] = useState<ClashVergeNode[]>([]);
  const [clashLoading, setClashLoading] = useState(false);
  const [clashSearch, setClashSearch] = useState('');
  const [importingNodeName, setImportingNodeName] = useState<string>();
  const [roleFilter, setRoleFilter] = useState<'all' | 'byo' | 'managed' | 'upstream' | 'exit'>('all');

  const openClashImport = async () => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `读取本机 Clash 节点需在${BRAND.browserNameZh}内运行`);
      return;
    }
    setClashModalOpen(true);
    setClashLoading(true);
    setClashSearch('');
    try {
      const nodes = await bridge.invoke('clashVerge:listNodes');
      setClashNodes(nodes);
    } catch (err) {
      setClashNodes([]);
      pushToast('error', formatError(err));
    } finally {
      setClashLoading(false);
    }
  };

  const handleImportClashNode = async (node: ClashVergeNode) => {
    const bridge = getLocalBridge();
    if (!bridge) return;
    setImportingNodeName(node.name);
    try {
      const existing = proxies.find(
        (px) => px.provider === 'clash-verge' && px.externalRef === node.name,
      );
      await bridge.invoke('clashVerge:syncCloudProxy', {
        nodeName: node.name,
        proxyId: existing?.id,
        label: existing?.label ?? `Clash · ${node.name}`,
      });
      pushToast('ok', `已加密同步 Clash 节点「${node.name}」至云端，macOS / Windows 均可直接使用`);
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setImportingNodeName(undefined);
    }
  };

  const handleSyncExistingClash = async (px: CloudProxy) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `同步本机 Clash 节点配置需在${BRAND.browserNameZh}内运行`);
      return;
    }
    if (!px.externalRef) {
      pushToast('error', '该代理缺少 Clash 节点名引用');
      return;
    }
    setSyncingClashId(px.id);
    try {
      await bridge.invoke('clashVerge:syncCloudProxy', {
        nodeName: px.externalRef,
        proxyId: px.id,
        label: px.label,
      });
      pushToast('ok', `已为「${px.label}」同步加密配置，换机可直接检测与启动`);
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setSyncingClashId(undefined);
    }
  };

  const handleProbe = async (proxyId: string) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `代理真实出口测速需在${BRAND.browserNameZh}内运行`);
      return;
    }
    setProbingId(proxyId);
    try {
      const ticket = await cloudApi.issueProbeTicket(proxyId);
      const health = await bridge.invoke('proxy:checkRoute', {
        proxyId,
        probeTicket: ticket.probeTicket,
        mode: 'full',
      });
      await cloudApi.updateProxyHealth(proxyId, health);
      pushToast(
        health.reachable ? 'ok' : 'error',
        health.reachable
          ? `探测可达：出口 ${health.exitIp ?? '未知'} (${health.latencyMs ?? '—'} ms)`
          : `代理不可达：${health.error ?? '连接失败'}`,
      );
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setProbingId(undefined);
    }
  };

  const enriched = proxies.map((px) => {
    const primaryExitCount = profiles.filter((p) => p.proxyId === px.id).length;
    const backupExitCount = profiles.filter((p) => p.backupProxyId === px.id).length;
    const upstreamCount = profiles.filter(
      (p) => p.proxyUpstreamIds.includes(px.id) || p.backupProxyUpstreamIds.includes(px.id),
    ).length;
    return { px, primaryExitCount, backupExitCount, upstreamCount };
  });

  const visible = enriched.filter(({ px, primaryExitCount, backupExitCount, upstreamCount }) => {
    if (roleFilter === 'byo') return px.source !== 'managed';
    if (roleFilter === 'managed') return px.source === 'managed';
    if (roleFilter === 'upstream') return upstreamCount > 0;
    if (roleFilter === 'exit') return primaryExitCount > 0 || backupExitCount > 0;
    return true;
  });

  return (
    <div className="content-wrap">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
            PROXY POOL · MULTI-HOP &amp; FAILOVER NODES
          </div>
          <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>代理管理</h1>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn" onClick={() => void openClashImport()}>
            从本机 Clash 导入
          </button>
          <button type="button" className="btn btn-cyan" onClick={onOpenCreate}>
            ＋ 添加自有代理
          </button>
          <button type="button" className="btn btn-cta" onClick={onOpenPurchase}>
            ＋ 购买托管设备 IP
          </button>
        </div>
      </div>

      {/* Role Filter Pills */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {(
          [
            ['all', `全部节点 (${proxies.length})`],
            ['upstream', '用作前置中转'],
            ['exit', '用作主/备出口'],
            ['byo', '自有代理 (BYO)'],
            ['managed', '平台托管节点'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`btn btn-sm${roleFilter === key ? ' btn-cyan' : ''}`}
            onClick={() => setRoleFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <div className="surface-card" style={{ padding: 48, textAlign: 'center', color: 'var(--ink-3)' }}>
          {proxies.length === 0
            ? '暂无代理节点。可点击右上角「添加自有代理」（支持用作前置中转、L1 主出口或 L2 备用出口），所有凭据均由云端信封加密托管。'
            : '当前筛选条件下无匹配代理节点。'}
        </div>
      ) : (
        <div className="cards-grid">
          {visible.map(({ px, primaryExitCount, backupExitCount, upstreamCount }) => (
            <div key={px.id} className="surface-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 650, display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <span>{px.label}</span>
                    <span className={`badge mono ${px.source === 'managed' ? 'badge-cyan' : 'badge-muted'}`}>
                      {px.source === 'managed' ? '平台托管' : px.provider === 'clash-verge' ? 'Clash 节点' : '自有代理'}
                    </span>
                    {px.provider === 'clash-verge' && (
                      <span className={`badge mono ${px.hasSecret ? 'badge-ok' : 'badge-warn'}`}>
                        {px.hasSecret ? '跨机已同步' : '待同步跨机配置'}
                      </span>
                    )}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 3 }}>
                    {px.provider === 'clash-verge'
                      ? `MIHOMO · 节点 ${px.externalRef ?? px.label}`
                      : `${px.protocol.toUpperCase()} · ${px.host}:${px.port}`}
                  </div>
                </div>
                <span
                  className="mono"
                  style={{
                    fontWeight: 700,
                    fontSize: 13,
                    color: px.lastHealth?.reachable ? 'var(--ok)' : 'var(--ink-3)',
                    flexShrink: 0,
                  }}
                >
                  {px.lastHealth?.latencyMs !== undefined ? `${px.lastHealth.latencyMs} ms` : '尚未检测'}
                </span>
              </div>

              {/* Multi-hop role usage badges */}
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {upstreamCount > 0 && (
                  <span className="badge mono" style={{ background: 'var(--indigo-soft)', color: 'var(--ink-1)' }}>
                    前置中转 · {upstreamCount} 台设备
                  </span>
                )}
                {primaryExitCount > 0 && (
                  <span className="badge badge-cyan mono">L1 主出口 · {primaryExitCount} 台</span>
                )}
                {backupExitCount > 0 && (
                  <span className="badge badge-warn mono">L2 备出口 · {backupExitCount} 台</span>
                )}
                {upstreamCount === 0 && primaryExitCount === 0 && backupExitCount === 0 && (
                  <span className="badge badge-muted mono">空闲待绑定（可作前置或出口）</span>
                )}
              </div>

              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-2)', display: 'flex', justifyContent: 'space-between', paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
                <span>{px.lastHealth?.exitIp ? `出口 ${px.lastHealth.exitIp}` : '待实测出口'}</span>
                <span>{px.secretVisible ? (px.hasSecret ? '密文托管' : '无密码') : '🔒 隐藏密文'}</span>
              </div>

              <div style={{ display: 'flex', gap: 8, marginTop: 'auto', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  disabled={probingId === px.id}
                  className="btn btn-sm btn-cyan"
                  onClick={() => void handleProbe(px.id)}
                >
                  {probingId === px.id ? '探测中…' : '本地实测出口'}
                </button>
                {px.provider === 'clash-verge' && !px.hasSecret && (
                  <button
                    type="button"
                    disabled={syncingClashId === px.id}
                    className="btn btn-sm btn-warn"
                    onClick={() => void handleSyncExistingClash(px)}
                  >
                    {syncingClashId === px.id ? '同步中…' : '同步本机配置'}
                  </button>
                )}
                <button type="button" className="btn btn-sm" onClick={() => onOpenEdit(px)}>
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={async () => {
                    try {
                      await cloudApi.deleteProxy(px.id);
                      pushToast('info', `已删除代理「${px.label}」`);
                      await refreshCloudData();
                    } catch (err) {
                      pushToast('error', formatError(err));
                    }
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {clashModalOpen && (
        <div
          className="overlay-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="从本机 Clash 导入节点"
          onClick={() => setClashModalOpen(false)}
        >
          <div
            className="glass-panel modal-card"
            style={{ maxWidth: 560, width: '92vw', maxHeight: '78vh', display: 'flex', flexDirection: 'column', gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>从本机 Clash 导入节点</h2>
                <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 3 }}>
                  导入时会将单节点配置经 AES-256-GCM 信封加密存至云端，换到其他 macOS / Windows 电脑也能直接使用。
                </div>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setClashModalOpen(false)}>
                ×
              </button>
            </div>

            <input
              type="search"
              className="input"
              placeholder="搜索 Clash 节点名称或协议类型…"
              value={clashSearch}
              onChange={(e) => setClashSearch(e.target.value)}
            />

            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 160 }}>
              {clashLoading ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  正在读取本机 Clash Verge 订阅节点…
                </div>
              ) : clashNodes.length === 0 ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  未读取到本机 Clash 节点，请确认当前电脑已安装 Clash Verge 并已同步订阅。
                </div>
              ) : (
                clashNodes
                  .filter((n) => {
                    const q = clashSearch.trim().toLowerCase();
                    if (!q) return true;
                    return `${n.name} ${n.type}`.toLowerCase().includes(q);
                  })
                  .map((node) => {
                    const synced = proxies.find(
                      (px) => px.provider === 'clash-verge' && px.externalRef === node.name && px.hasSecret,
                    );
                    const busy = importingNodeName === node.name;
                    return (
                      <div
                        key={node.name}
                        className="surface-card"
                        style={{ padding: '9px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {node.name}
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                            {node.type.toUpperCase()}
                            {synced ? ' · 已同步跨机配置' : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          className={`btn btn-sm ${synced ? '' : 'btn-cyan'}`}
                          onClick={() => void handleImportClashNode(node)}
                        >
                          {busy ? '加密同步中…' : synced ? '更新配置' : '加密导入'}
                        </button>
                      </div>
                    );
                  })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function TeamAndLeasesView({ onForceTakeover }: { onForceTakeover: (profileId: string) => void }) {
  const { leases, profiles, organization, pushToast, refreshCloudData } = useConsoleStore();
  const [orgName, setOrgName] = useState('');
  const [creating, setCreating] = useState(false);
  const [directory, setDirectory] = useState<OrganizationDirectory>();
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'leader' | 'operator' | 'auditor'>('operator');
  const [inviting, setInviting] = useState(false);

  const loadDirectory = async () => {
    if (organization?.status !== 'ready') return;
    try {
      setDirectory(await cloudApi.listOrganizationMembers());
    } catch {
      // non-admin roles may not view full directory
    }
  };

  useEffect(() => {
    void loadDirectory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organization?.status]);

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || inviting) return;
    setInviting(true);
    try {
      await cloudApi.inviteOrganizationMember({
        email: inviteEmail.trim(),
        role: inviteRole,
        profileScope: { mode: 'all' },
      });
      setInviteEmail('');
      pushToast('ok', '已发送团队成员邀请');
      await loadDirectory();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="content-wrap">
      <div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
          RBAC & REAL-TIME LEASE CONTROL
        </div>
        <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>团队权限与实时设备租约</h1>
      </div>

      {/* Live Leases */}
      <div className="surface-card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>当前云端活跃租约（防止多端双开）</h2>
          <span className="badge badge-cyan mono">{leases.length} 条活跃心跳 · TTL 90s</span>
        </div>
        {leases.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--ink-3)', padding: '12px 0' }}>
            当前没有运行中的店铺租约。任意成员启动店铺时，系统会自动抢占租约并持续心跳续期。
          </div>
        ) : (
          leases.map((lease) => {
            const p = profiles.find((item) => item.id === lease.profileId);
            return (
              <div
                key={lease.profileId}
                style={{
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="led led-cyan" />
                  <strong>{p?.name ?? lease.profileId}</strong>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-2)' }}>
                    持有者：{lease.holderDisplayName} ({lease.holderDeviceName})
                  </span>
                </div>
                <button type="button" className="btn btn-sm btn-warn" onClick={() => onForceTakeover(lease.profileId)}>
                  管理员强制释放租约
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Organization */}
      <div className="surface-card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>团队组织工作空间</h2>
        {organization?.status === 'ready' && organization.context ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
              <div>
                <div style={{ fontWeight: 650, fontSize: 15 }}>{organization.context.organization.name}</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 3 }}>
                  你的角色：{organization.context.membership.role.toUpperCase()} · 成员数 {organization.context.memberCount}
                </div>
              </div>
              <span className="badge badge-ok mono">ORGANIZATION ACTIVE</span>
            </div>

            {(organization.context.membership.role === 'owner' ||
              organization.context.membership.role === 'admin') && (
              <form onSubmit={(e) => void handleInvite(e)} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  className="input-field mono"
                  style={{ maxWidth: 260 }}
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="输入成员邮箱邀请加入团队…"
                  required
                />
                <select
                  className="input-field"
                  style={{ width: 130 }}
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as typeof inviteRole)}
                >
                  <option value="operator">操作员</option>
                  <option value="leader">组长</option>
                  <option value="admin">管理员</option>
                  <option value="auditor">审计员</option>
                </select>
                <button type="submit" disabled={inviting} className="btn btn-cta">
                  {inviting ? '发送中…' : '邀请成员'}
                </button>
              </form>
            )}

            {directory && directory.members.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>组织成员 ({directory.members.length})</div>
                {directory.members.map((m) => (
                  <div
                    key={m.membership.id}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 9,
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <strong>{m.displayName}</strong>{' '}
                      <span className="mono" style={{ color: 'var(--ink-3)' }}>({m.email})</span>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span className="badge badge-cyan mono">{m.membership.role.toUpperCase()}</span>
                      <span className="badge badge-muted mono">{m.membership.status}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              className="input-field"
              style={{ maxWidth: 280 }}
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              placeholder="输入团队名称以开启多人协作…"
            />
            <button
              type="button"
              disabled={creating || !orgName.trim()}
              className="btn btn-cta"
              onClick={async () => {
                setCreating(true);
                try {
                  await cloudApi.createOrganization(orgName.trim());
                  setOrgName('');
                  pushToast('ok', '团队组织创建成功，可在顶栏切换工作空间');
                  await refreshCloudData();
                } catch (err) {
                  pushToast('error', formatError(err));
                } finally {
                  setCreating(false);
                }
              }}
            >
              创建团队组织
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function AuditView() {
  const { auditEvents } = useConsoleStore();
  return (
    <div className="content-wrap">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
            IMMUTABLE HASH-CHAIN LOGS
          </div>
          <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>风控与安全审计哈希链</h1>
        </div>
        <span className="badge badge-ok mono">
          CHAIN INTEGRITY · {auditEvents.length} EVENTS
        </span>
      </div>

      <div className="surface-card" style={{ overflow: 'hidden' }}>
        {auditEvents.length === 0 ? (
          <div style={{ padding: 36, textAlign: 'center', color: 'var(--ink-3)' }}>暂无审计事件</div>
        ) : (
          auditEvents.map((ev) => (
            <div
              key={ev.id}
              style={{
                padding: '11px 16px',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                  {ev.createdAt.replace('T', ' ').slice(0, 19)}
                </span>
                <span className="badge badge-cyan mono">{ev.action}</span>
                <span style={{ fontWeight: 550 }}>{ev.detail}</span>
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', display: 'flex', gap: 10 }}>
                <span>{ev.actorDisplayName}</span>
                <span style={{ color: 'var(--ok)' }}>#{ev.eventHash.slice(0, 8)}</span>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function BillingReservedView() {
  const { profiles, proxies } = useConsoleStore();
  const managedCount = proxies.filter((p) => p.source === 'managed').length;
  return (
    <div className="content-wrap">
      <div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
          CLOUD SUBSCRIPTION & ENTITLEMENT HOOKS
        </div>
        <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>费用与配额管理（商业化预留）</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--ink-2)', fontSize: 12 }}>
          云端服务端已预留统一 Entitlement 校验钩子与托管代理资产字段；后续上线套餐购买、微信/支付宝/对公收款与托管 IP 商城时，客户端零升级直接启用。
        </p>
      </div>
      <div className="kpi-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <div className="surface-card" style={{ padding: 18 }}>
          <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端环境使用量</div>
          <div className="mono" style={{ fontSize: 24, fontWeight: 750, color: 'var(--cyan)', marginTop: 6 }}>
            {profiles.length} 台
          </div>
          <div style={{ fontSize: 11, color: 'var(--ink-2)', marginTop: 4 }}>到期仅冻结启动，永不删除历史数据</div>
        </div>
        <div className="surface-card" style={{ padding: 18 }}>
          <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>平台托管代理设备</div>
          <div className="mono" style={{ fontSize: 24, fontWeight: 750, color: 'var(--indigo)', marginTop: 6 }}>
            {managedCount} 台
          </div>
          <div style={{ fontSize: 11, color: 'var(--ink-2)', marginTop: 4 }}>支持隐藏原始账密，防越权导出</div>
        </div>
        <div className="surface-card" style={{ padding: 18 }}>
          <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>客户端升级依赖</div>
          <div className="mono" style={{ fontSize: 24, fontWeight: 750, color: 'var(--ok)', marginTop: 6 }}>
            0 次
          </div>
          <div style={{ fontSize: 11, color: 'var(--ink-2)', marginTop: 4 }}>所有商业化功能纯 Web + Go 服务端迭代</div>
        </div>
      </div>
    </div>
  );
}

export function PluginsView() {
  return (
    <div className="content-wrap">
      <div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
          EXTENSION ECOSYSTEM
        </div>
        <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>插件中心</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--ink-2)', fontSize: 12 }}>
          云端统一分发与版本托管，支持后续按分组或单台隔离设备一键挂载官方及团队私有扩展。
        </p>
      </div>
      <div className="cards-grid">
        <div className="surface-card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>{BRAND.helperNameZh}</strong>
            <span className="badge badge-ok mono">内置就绪</span>
          </div>
          <p style={{ fontSize: 12, color: 'var(--ink-2)', margin: '8px 0 0' }}>
            配合主进程零明文 CDP 自动填充、Passkey 虚拟认证器与站点 Origin 精确校验。
          </p>
        </div>
        <div className="surface-card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>跨境选品与运营扩展池</strong>
            <span className="badge badge-cyan mono">云端扩展位</span>
          </div>
          <p style={{ fontSize: 12, color: 'var(--ink-2)', margin: '8px 0 0' }}>
            预留按店铺环境绑定的插件分发通道，升级无需重装客户端。
          </p>
        </div>
      </div>
    </div>
  );
}

export function AgentRpaView() {
  const { workflows } = useConsoleStore();
  return (
    <div className="content-wrap">
      <div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>
          AI AGENT & CDP AUTOMATION ENGINE
        </div>
        <h1 style={{ margin: '4px 0 0', fontSize: 22, fontWeight: 750 }}>AI Agent 与自动化引擎</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--ink-2)', fontSize: 12 }}>
          工作流与任务模板统一存云端；执行指令经{BRAND.engineNameZh}下发至本机{BRAND.kernelNameZh}无痕执行。
        </p>
      </div>
      <div className="surface-card" style={{ padding: 24 }}>
        {workflows.length === 0 ? (
          <div style={{ color: 'var(--ink-3)', fontSize: 12 }}>
            当前云端工作空间共有 0 条共享工作流模板。后续可在 Web 端直接编排并一键批量下发至多台隔离设备。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {workflows.map((wf) => (
              <div key={wf.id} style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between' }}>
                <div>
                  <strong>{wf.name}</strong>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>{wf.description ?? '云端共享自动化工作流'}</div>
                </div>
                <span className="badge badge-cyan mono">v{wf.version}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
