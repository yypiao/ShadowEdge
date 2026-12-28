import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ClashVergeNode, CloudProxy, OrganizationDirectory, ProxyHealth } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND } from '../lib/brand.js';
import {
  dedupeClashNodes,
  findDuplicateCloudProxies,
  findExistingClashProxy,
  planClashBatchImport,
} from '../lib/clash-import.js';
import {
  classifyProxyCategory,
  groupProxiesByCategory,
  type ProxyCategory,
} from '../lib/proxy-groups.js';

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function latencyTone(health?: ProxyHealth): { label: string; bg: string; color: string; border: string } {
  if (!health) {
    return { label: '未测速', bg: 'var(--bg-surface-soft)', color: 'var(--ink-3)', border: 'var(--border-subtle)' };
  }
  if (!health.reachable) {
    return { label: '不可达', bg: 'var(--danger-soft)', color: 'var(--danger)', border: 'rgba(244,63,94,0.35)' };
  }
  const ms = health.latencyMs;
  if (ms === undefined) {
    return { label: '可达', bg: 'var(--ok-soft)', color: 'var(--ok)', border: 'rgba(16,185,129,0.35)' };
  }
  if (ms < 180) {
    return { label: `${ms} ms`, bg: 'var(--ok-soft)', color: 'var(--ok)', border: 'rgba(16,185,129,0.35)' };
  }
  if (ms < 450) {
    return { label: `${ms} ms`, bg: 'var(--warn-soft)', color: 'var(--warn)', border: 'rgba(245,158,11,0.35)' };
  }
  return { label: `${ms} ms`, bg: 'var(--danger-soft)', color: 'var(--danger)', border: 'rgba(244,63,94,0.35)' };
}

function formatLocation(health?: ProxyHealth): string {
  if (!health?.geo) return '';
  const parts = [health.geo.country, health.geo.city].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  if (health.geo.timezone) return health.geo.timezone;
  return '';
}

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
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [localHealth, setLocalHealth] = useState<Record<string, ProxyHealth>>({});
  const [probeErrors, setProbeErrors] = useState<Record<string, string>>({});
  const [copiedIpId, setCopiedIpId] = useState<string>();
  const [batchProbing, setBatchProbing] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const batchCancelledRef = useRef(false);
  const [syncingClashId, setSyncingClashId] = useState<string>();
  const [clashModalOpen, setClashModalOpen] = useState(false);
  const [clashNodes, setClashNodes] = useState<ClashVergeNode[]>([]);
  const [clashLoading, setClashLoading] = useState(false);
  const [clashSearch, setClashSearch] = useState('');
  const [importingNodeName, setImportingNodeName] = useState<string>();
  const [selectedClashNames, setSelectedClashNames] = useState<Set<string>>(() => new Set());
  const [skipSyncedClash, setSkipSyncedClash] = useState(true);
  const [clashBatchImporting, setClashBatchImporting] = useState(false);
  const [clashBatchProgress, setClashBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const clashBatchCancelledRef = useRef(false);
  const [dedupingProxies, setDedupingProxies] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | 'purchased' | 'byo' | 'imported' | 'upstream' | 'exit'>('all');
  const [healthFilter, setHealthFilter] = useState<'all' | 'ok' | 'bad' | 'untested'>('all');
  const [sortByLatency, setSortByLatency] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'card'>('list');
  const [collapsedGroups, setCollapsedGroups] = useState<Partial<Record<ProxyCategory, boolean>>>({});

  const boundProxyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of profiles) {
      if (p.proxyId) ids.add(p.proxyId);
      if (p.backupProxyId) ids.add(p.backupProxyId);
      for (const up of p.proxyUpstreamIds) ids.add(up);
      for (const up of p.backupProxyUpstreamIds) ids.add(up);
    }
    return ids;
  }, [profiles]);

  const duplicateSummary = useMemo(
    () => findDuplicateCloudProxies(proxies, boundProxyIds),
    [proxies, boundProxyIds],
  );

  const cleanupDuplicateProxies = async (clashOnly: boolean): Promise<number> => {
    try {
      const latest = await cloudApi.listProxies();
      const { duplicateIds } = findDuplicateCloudProxies(latest, boundProxyIds, { clashOnly });
      let removed = 0;
      for (const id of duplicateIds) {
        try {
          await cloudApi.deleteProxy(id);
          removed += 1;
        } catch {
          // 忽略已被并发删除或被占用的条目
        }
      }
      return removed;
    } catch {
      return 0;
    }
  };

  const handleManualDedupe = async () => {
    if (dedupingProxies || duplicateSummary.duplicateIds.length === 0) return;
    setDedupingProxies(true);
    try {
      const removed = await cleanupDuplicateProxies(false);
      await refreshCloudData();
      if (removed > 0) {
        pushToast('ok', `已去重清理 ${removed} 条重复代理节点`);
      } else {
        pushToast('info', '未发现可清理的重复代理节点');
      }
    } finally {
      setDedupingProxies(false);
    }
  };

  const openClashImport = async () => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `读取本机 Clash 节点需在${BRAND.browserNameZh}内运行`);
      return;
    }
    setClashModalOpen(true);
    setClashLoading(true);
    setClashSearch('');
    setSelectedClashNames(new Set());
    setClashBatchProgress(null);
    try {
      const nodes = await bridge.invoke('clashVerge:listNodes');
      setClashNodes(dedupeClashNodes(nodes));
    } catch (err) {
      setClashNodes([]);
      pushToast('error', formatError(err));
    } finally {
      setClashLoading(false);
    }
  };

  const handleImportClashNode = async (node: ClashVergeNode) => {
    const bridge = getLocalBridge();
    if (!bridge || clashBatchImporting) return;
    setImportingNodeName(node.name);
    try {
      const existing = findExistingClashProxy(proxies, node.name);
      await bridge.invoke('clashVerge:syncCloudProxy', {
        nodeName: node.name,
        proxyId: existing?.id,
        label: existing?.label ?? `Clash · ${node.name}`,
      });
      const deduped = await cleanupDuplicateProxies(true);
      setSelectedClashNames((prev) => {
        if (!prev.has(node.name)) return prev;
        const next = new Set(prev);
        next.delete(node.name);
        return next;
      });
      pushToast(
        'ok',
        deduped > 0
          ? `已加密同步 Clash 节点「${node.name}」至云端，并自动去重清理 ${deduped} 条重复记录`
          : `已加密同步 Clash 节点「${node.name}」至云端，换机可直接测速和启动`,
      );
      await refreshCloudData();
    } catch (err) {
      pushToast('error', formatError(err));
    } finally {
      setImportingNodeName(undefined);
    }
  };

  const handleBatchImportClashNodes = async () => {
    const bridge = getLocalBridge();
    if (!bridge || clashBatchImporting || selectedClashNames.size === 0) return;
    const selectedNodes = clashNodes.filter((n) => selectedClashNames.has(n.name));
    const plan = planClashBatchImport(selectedNodes, proxies, { skipSynced: skipSyncedClash });

    if (plan.toSync.length === 0) {
      setClashBatchImporting(true);
      try {
        const deduped = await cleanupDuplicateProxies(true);
        if (deduped > 0) {
          await refreshCloudData();
          pushToast('ok', `所选 ${plan.skipped.length} 个节点均已导入，已自动去重清理 ${deduped} 条重复记录`);
        } else {
          pushToast('info', `所选 ${plan.skipped.length} 个节点均已导入，已自动去重跳过`);
        }
        setSelectedClashNames(new Set());
      } finally {
        setClashBatchImporting(false);
      }
      return;
    }

    clashBatchCancelledRef.current = false;
    setClashBatchImporting(true);
    setClashBatchProgress({ done: 0, total: plan.toSync.length });
    let cursor = 0;
    let done = 0;
    let succeeded = 0;
    let failed = 0;
    const succeededNames = new Set<string>();
    const concurrency = Math.min(3, plan.toSync.length);

    const worker = async () => {
      while (!clashBatchCancelledRef.current) {
        const idx = cursor++;
        if (idx >= plan.toSync.length) break;
        const item = plan.toSync[idx]!;
        try {
          await bridge.invoke('clashVerge:syncCloudProxy', {
            nodeName: item.node.name,
            proxyId: item.existingProxyId,
            label: item.label,
          });
          succeeded += 1;
          succeededNames.add(item.node.name);
        } catch {
          failed += 1;
        } finally {
          done += 1;
          setClashBatchProgress({ done, total: plan.toSync.length });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      const deduped = await cleanupDuplicateProxies(true);
      await refreshCloudData();
      setSelectedClashNames((prev) => {
        const next = new Set(prev);
        for (const name of succeededNames) next.delete(name);
        for (const skipped of plan.skipped) next.delete(skipped.name);
        return next;
      });
      const parts: string[] = [];
      if (succeeded > 0) parts.push(`成功 ${succeeded} 个`);
      if (plan.skipped.length > 0) parts.push(`去重跳过 ${plan.skipped.length} 个`);
      if (deduped > 0) parts.push(`清理重复 ${deduped} 条`);
      if (failed > 0) parts.push(`失败 ${failed} 个`);
      const prefix = clashBatchCancelledRef.current ? '已停止批量导入' : '批量导入完成';
      pushToast(failed > 0 && succeeded === 0 ? 'error' : failed > 0 ? 'warn' : 'ok', `${prefix}：${parts.join('，')}`);
    } finally {
      setClashBatchImporting(false);
      setClashBatchProgress(null);
    }
  };

  const handleSyncExistingClash = async (px: CloudProxy) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      setProbeErrors((prev) => ({ ...prev, [px.id]: `需在${BRAND.browserNameZh}客户端内打开才能读取本机 Clash 节点` }));
      return;
    }
    if (!px.externalRef) {
      setProbeErrors((prev) => ({ ...prev, [px.id]: '该代理缺少 Clash 节点名引用' }));
      return;
    }
    setSyncingClashId(px.id);
    try {
      await bridge.invoke('clashVerge:syncCloudProxy', {
        nodeName: px.externalRef,
        proxyId: px.id,
        label: px.label,
      });
      setProbeErrors((prev) => {
        const next = { ...prev };
        delete next[px.id];
        return next;
      });
      await refreshCloudData();
    } catch (err) {
      setProbeErrors((prev) => ({ ...prev, [px.id]: formatError(err) }));
    } finally {
      setSyncingClashId(undefined);
    }
  };

  const probeOne = async (proxyId: string, silentRefresh = false) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      setProbeErrors((prev) => ({
        ...prev,
        [proxyId]: `纯网页模式无法本地测速，请在${BRAND.browserNameZh}客户端内打开`,
      }));
      return;
    }
    setProbingIds((prev) => ({ ...prev, [proxyId]: true }));
    setProbeErrors((prev) => {
      const next = { ...prev };
      delete next[proxyId];
      return next;
    });
    try {
      const ticket = await cloudApi.issueProbeTicket(proxyId);
      const health = await bridge.invoke('proxy:checkRoute', {
        proxyId,
        probeTicket: ticket.probeTicket,
        mode: 'full',
      });
      // 结果立即保留在当前卡片/行上，不依赖右下角 Toast
      setLocalHealth((prev) => ({ ...prev, [proxyId]: health }));
      if (!health.reachable && health.error) {
        setProbeErrors((prev) => ({ ...prev, [proxyId]: health.error || '连接失败' }));
      }
      await cloudApi.updateProxyHealth(proxyId, health).catch(() => undefined);
      if (!silentRefresh) {
        void refreshCloudData();
      }
    } catch (err) {
      const msg = formatError(err);
      setProbeErrors((prev) => ({ ...prev, [proxyId]: msg }));
      setLocalHealth((prev) => ({
        ...prev,
        [proxyId]: {
          proxyId,
          reachable: false,
          checkedAt: new Date().toISOString(),
          error: msg,
        },
      }));
    } finally {
      setProbingIds((prev) => {
        const next = { ...prev };
        delete next[proxyId];
        return next;
      });
    }
  };

  const handleBatchProbe = async (targets: CloudProxy[]) => {
    if (targets.length === 0) return;
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `批量测速需在${BRAND.browserNameZh}客户端内运行`);
      return;
    }
    batchCancelledRef.current = false;
    setBatchProbing(true);
    setBatchProgress({ done: 0, total: targets.length });
    let cursor = 0;
    let done = 0;
    const concurrency = Math.min(3, targets.length);
    const worker = async () => {
      while (!batchCancelledRef.current) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        await probeOne(targets[idx].id, true);
        done += 1;
        setBatchProgress({ done, total: targets.length });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    setBatchProbing(false);
    setBatchProgress(null);
    void refreshCloudData();
  };

  const copyExitIp = async (proxyId: string, ip: string) => {
    try {
      await navigator.clipboard.writeText(ip);
      setCopiedIpId(proxyId);
      setTimeout(() => setCopiedIpId((cur) => (cur === proxyId ? undefined : cur)), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const enriched = proxies.map((px) => {
    const health = localHealth[px.id] ?? px.lastHealth;
    const errMsg = probeErrors[px.id] ?? (!health?.reachable ? health?.error : undefined);
    const primaryExitProfiles = profiles.filter((p) => p.proxyId === px.id);
    const backupExitProfiles = profiles.filter((p) => p.backupProxyId === px.id);
    const upstreamProfiles = profiles.filter(
      (p) => p.proxyUpstreamIds.includes(px.id) || p.backupProxyUpstreamIds.includes(px.id),
    );
    const boundBindings = [
      ...primaryExitProfiles.map((p) => ({ key: `primary-${p.id}`, role: '主出口' as const, shortRole: '主', badgeClass: 'badge-cyan', name: p.name })),
      ...backupExitProfiles.map((p) => ({ key: `backup-${p.id}`, role: '备出口' as const, shortRole: '备', badgeClass: 'badge-warn', name: p.name })),
      ...upstreamProfiles.map((p) => ({ key: `upstream-${p.id}`, role: '中转' as const, shortRole: '中转', badgeClass: 'badge-muted', name: p.name })),
    ];
    return {
      px,
      health,
      errMsg,
      primaryExitCount: primaryExitProfiles.length,
      backupExitCount: backupExitProfiles.length,
      upstreamCount: upstreamProfiles.length,
      boundBindings,
    };
  });

  const okCount = enriched.filter((e) => e.health?.reachable).length;
  const badCount = enriched.filter((e) => e.health && !e.health.reachable).length;
  const untestedCount = enriched.filter((e) => !e.health).length;
  const purchasedTotal = proxies.filter((px) => classifyProxyCategory(px) === 'purchased').length;
  const byoTotal = proxies.filter((px) => classifyProxyCategory(px) === 'byo').length;
  const importedTotal = proxies.filter((px) => classifyProxyCategory(px) === 'imported').length;

  const q = keyword.trim().toLowerCase();
  const visible = enriched
    .filter(({ px, health, primaryExitCount, backupExitCount, upstreamCount, boundBindings }) => {
      const category = classifyProxyCategory(px);
      if (roleFilter === 'purchased' && category !== 'purchased') return false;
      if (roleFilter === 'byo' && category !== 'byo') return false;
      if (roleFilter === 'imported' && category !== 'imported') return false;
      if (roleFilter === 'upstream' && upstreamCount === 0) return false;
      if (roleFilter === 'exit' && primaryExitCount === 0 && backupExitCount === 0) return false;
      if (healthFilter === 'ok' && !health?.reachable) return false;
      if (healthFilter === 'bad' && (!health || health.reachable)) return false;
      if (healthFilter === 'untested' && Boolean(health)) return false;
      if (q) {
        const boundNames = boundBindings.map((b) => b.name).join(' ');
        const hay = `${px.label} ${px.externalRef ?? ''} ${px.host} ${health?.exitIp ?? ''} ${health?.geo?.country ?? ''} ${health?.geo?.city ?? ''} ${boundNames}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (!sortByLatency) return 0;
      const la = a.health?.reachable ? (a.health.latencyMs ?? 99998) : 99999;
      const lb = b.health?.reachable ? (b.health.latencyMs ?? 99998) : 99999;
      return la - lb;
    });

  const hasActiveFilter = Boolean(q) || healthFilter !== 'all' || roleFilter === 'exit' || roleFilter === 'upstream';
  const groupedVisible = groupProxiesByCategory(visible).filter((group) => {
    if (roleFilter === 'purchased' || roleFilter === 'byo' || roleFilter === 'imported') {
      return group.key === roleFilter;
    }
    if (hasActiveFilter) {
      return group.items.length > 0;
    }
    return true;
  });

  const toggleGroupCollapsed = (key: ProxyCategory) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderProxyTable = (items: typeof visible) => (
    <div className="surface-card tactical-table-wrap">
      <table className="tactical-table">
        <thead>
          <tr>
            <th>节点名称</th>
            <th>延迟 / 状态</th>
            <th>实测出口 IP 与地区</th>
            <th>绑定店铺</th>
            <th style={{ textAlign: 'right' }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {items.map(({ px, health, errMsg, boundBindings }) => {
            const isProbing = Boolean(probingIds[px.id]);
            const tone = latencyTone(health);
            const loc = formatLocation(health);
            return (
              <tr key={px.id}>
                <td>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{px.label}</div>
                  <div style={{ display: 'flex', gap: 5, marginTop: 3, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className="badge badge-muted mono" style={{ fontSize: 10 }}>
                      {px.source === 'managed' ? '平台托管' : px.provider === 'clash-verge' ? 'Clash' : px.protocol.toUpperCase()}
                    </span>
                    {px.provider === 'clash-verge' && (
                      <span className={`badge mono ${px.hasSecret ? 'badge-ok' : 'badge-warn'}`} style={{ fontSize: 10 }}>
                        {px.hasSecret ? '跨机可用' : '需同步配置'}
                      </span>
                    )}
                    {px.provider !== 'clash-verge' && (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>{px.host}:{px.port}</span>
                    )}
                  </div>
                </td>
                <td>
                  <span
                    className="mono"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '3px 9px',
                      borderRadius: 999,
                      fontSize: 12,
                      fontWeight: 700,
                      background: isProbing ? 'var(--cyan-soft)' : tone.bg,
                      color: isProbing ? 'var(--cyan)' : tone.color,
                      border: `1px solid ${isProbing ? 'rgba(14,165,233,0.35)' : tone.border}`,
                    }}
                  >
                    {isProbing ? '测速中…' : tone.label}
                  </span>
                  {health?.checkedAt && !isProbing && (
                    <div className="mono" style={{ fontSize: 10, color: 'var(--ink-3)', marginTop: 3 }}>
                      {formatShortTime(health.checkedAt)}
                    </div>
                  )}
                </td>
                <td>
                  {errMsg ? (
                    <div style={{ fontSize: 12, color: 'var(--danger)', maxWidth: 280 }}>{errMsg}</div>
                  ) : health?.exitIp ? (
                    <div>
                      <button
                        type="button"
                        className="mono"
                        title="点击复制出口 IP"
                        onClick={() => void copyExitIp(px.id, health.exitIp!)}
                        style={{
                          border: 0,
                          background: 'transparent',
                          padding: 0,
                          cursor: 'pointer',
                          fontWeight: 600,
                          fontSize: 12,
                          color: 'var(--ink-1)',
                        }}
                      >
                        {health.exitIp} {copiedIpId === px.id ? '✓ 已复制' : ''}
                      </button>
                      {loc && <div style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>{loc}</div>}
                    </div>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>点击右侧「测速」获取</span>
                  )}
                </td>
                <td>
                  {boundBindings.length > 0 ? (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', maxWidth: 280 }}>
                      {boundBindings.map((b) => (
                        <span
                          key={b.key}
                          className={`badge ${b.badgeClass}`}
                          title={`${b.role}：${b.name}`}
                          style={{
                            fontSize: 11,
                            maxWidth: 220,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {b.shortRole} · {b.name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>未绑定</span>
                  )}
                </td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <button
                      type="button"
                      disabled={isProbing}
                      className="btn btn-sm btn-cyan"
                      onClick={() => void probeOne(px.id)}
                    >
                      {isProbing ? '测速中…' : health ? '重测' : '测速'}
                    </button>
                    {px.provider === 'clash-verge' && !px.hasSecret && (
                      <button
                        type="button"
                        disabled={syncingClashId === px.id}
                        className="btn btn-sm btn-warn"
                        onClick={() => void handleSyncExistingClash(px)}
                      >
                        {syncingClashId === px.id ? '同步中…' : '同步'}
                      </button>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => onOpenEdit(px)}>
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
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
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const renderProxyCards = (items: typeof visible) => (
    <div className="cards-grid">
      {items.map(({ px, health, errMsg, boundBindings }) => {
        const isProbing = Boolean(probingIds[px.id]);
        const tone = latencyTone(health);
        const loc = formatLocation(health);
        return (
          <div key={px.id} className="surface-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* Header: Name + Prominent Latency Pill */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 650, fontSize: 14, lineHeight: 1.35, wordBreak: 'break-word' }}>
                  {px.label}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 5, flexWrap: 'wrap' }}>
                  <span className={`badge mono ${px.source === 'managed' ? 'badge-cyan' : 'badge-muted'}`} style={{ fontSize: 10 }}>
                    {px.source === 'managed' ? '平台托管' : px.provider === 'clash-verge' ? 'Clash 节点' : px.protocol.toUpperCase()}
                  </span>
                  {px.provider === 'clash-verge' && (
                    <span className={`badge mono ${px.hasSecret ? 'badge-ok' : 'badge-warn'}`} style={{ fontSize: 10 }}>
                      {px.hasSecret ? '跨机可用' : '待同步'}
                    </span>
                  )}
                  {boundBindings.map((b) => (
                    <span
                      key={b.key}
                      className={`badge ${b.badgeClass}`}
                      title={`${b.role}：${b.name}`}
                      style={{
                        fontSize: 10,
                        maxWidth: 180,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {b.shortRole} · {b.name}
                    </span>
                  ))}
                </div>
              </div>
              <span
                className="mono"
                style={{
                  flexShrink: 0,
                  padding: '4px 10px',
                  borderRadius: 999,
                  fontSize: 13,
                  fontWeight: 750,
                  background: isProbing ? 'var(--cyan-soft)' : tone.bg,
                  color: isProbing ? 'var(--cyan)' : tone.color,
                  border: `1px solid ${isProbing ? 'rgba(14,165,233,0.35)' : tone.border}`,
                }}
              >
                {isProbing ? '测速中…' : tone.label}
              </span>
            </div>

            {/* Inline Real-Time Probe Result Box — stays permanently on this card */}
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 9,
                background: errMsg
                  ? 'var(--danger-soft)'
                  : health?.reachable
                    ? 'var(--ok-soft)'
                    : 'var(--bg-surface-soft)',
                border: `1px solid ${
                  errMsg
                    ? 'rgba(244,63,94,0.28)'
                    : health?.reachable
                      ? 'rgba(16,185,129,0.25)'
                      : 'var(--border-subtle)'
                }`,
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              {isProbing ? (
                <div style={{ color: 'var(--cyan)', fontWeight: 600 }}>正在通过本机引擎实测真实出口 IP 与延迟…</div>
              ) : errMsg ? (
                <div style={{ color: 'var(--danger)', lineHeight: 1.45, wordBreak: 'break-word' }}>
                  <strong>实测失败：</strong>
                  {errMsg}
                </div>
              ) : health?.reachable ? (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="mono"
                      title="点击复制出口 IP"
                      onClick={() => health.exitIp && void copyExitIp(px.id, health.exitIp)}
                      style={{
                        border: 0,
                        background: 'transparent',
                        padding: 0,
                        cursor: 'pointer',
                        color: 'var(--ink-1)',
                        fontWeight: 700,
                        fontSize: 12.5,
                      }}
                    >
                      ● 出口 {health.exitIp ?? '已连通'}
                      {copiedIpId === px.id ? '  ✓ 已复制' : ''}
                    </button>
                    {health.checkedAt && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-3)' }}>
                        {formatShortTime(health.checkedAt)}
                      </span>
                    )}
                  </div>
                  {loc && (
                    <div style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>
                      归属地：{loc}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ color: 'var(--ink-3)', display: 'flex', justifyContent: 'space-between' }}>
                  <span>{px.provider === 'clash-verge' ? '尚未测速，点击下方「测速」查看延迟与出口' : `${px.host}:${px.port} · 尚未测速`}</span>
                </div>
              )}
            </div>

            {/* Actions */}
            <div style={{ display: 'flex', gap: 7, marginTop: 'auto', flexWrap: 'wrap' }}>
              <button
                type="button"
                disabled={isProbing}
                className="btn btn-sm btn-cyan"
                onClick={() => void probeOne(px.id)}
              >
                {isProbing ? '测速中…' : health ? '重测' : '测速'}
              </button>
              {px.provider === 'clash-verge' && !px.hasSecret && (
                <button
                  type="button"
                  disabled={syncingClashId === px.id}
                  className="btn btn-sm btn-warn"
                  onClick={() => void handleSyncExistingClash(px)}
                >
                  {syncingClashId === px.id ? '同步中…' : '同步配置'}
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
        );
      })}
    </div>
  );

  return (
    <div className="content-wrap">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 21, fontWeight: 750 }}>设备管理</h1>
          <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 3 }}>
            共 {proxies.length} 条节点（购买 {purchasedTotal} · 自有 {byoTotal} · 导入 {importedTotal}）· 可用 <strong style={{ color: 'var(--ok)' }}>{okCount}</strong> · 异常 <strong style={{ color: badCount > 0 ? 'var(--danger)' : 'var(--ink-3)' }}>{badCount}</strong> · 未测 {untestedCount}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {batchProbing ? (
            <button
              type="button"
              className="btn btn-warn"
              onClick={() => {
                batchCancelledRef.current = true;
              }}
            >
              停止测速 ({batchProgress?.done ?? 0}/{batchProgress?.total ?? 0})
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-cyan"
              disabled={visible.length === 0}
              onClick={() => void handleBatchProbe(visible.map((v) => v.px))}
            >
              一键全部测速 ({visible.length})
            </button>
          )}
          {duplicateSummary.duplicateIds.length > 0 && (
            <button
              type="button"
              className="btn btn-warn"
              disabled={dedupingProxies}
              onClick={() => void handleManualDedupe()}
              title="保留已绑定/已同步/最新节点，清理其余重复代理"
            >
              {dedupingProxies ? '去重中…' : `一键去重 (${duplicateSummary.duplicateIds.length})`}
            </button>
          )}
          <button type="button" className="btn" onClick={() => void openClashImport()}>
            从本机 Clash 导入
          </button>
          <button type="button" className="btn" onClick={onOpenCreate}>
            ＋ 添加自有代理
          </button>
          <button type="button" className="btn btn-cta" onClick={onOpenPurchase}>
            ＋ 购买托管 IP
          </button>
        </div>
      </div>

      {/* Search + Health Status Filter + Sort + View Mode */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="search"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索节点名、出口 IP 或地区…"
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
              ['all', `全部 (${proxies.length})`],
              ['ok', `可用 (${okCount})`],
              ['bad', `异常 (${badCount})`],
              ['untested', `未测 (${untestedCount})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`btn btn-sm${healthFilter === key ? ' btn-cyan' : ''}`}
              onClick={() => setHealthFilter(key)}
            >
              {label}
            </button>
          ))}
          <select
            aria-label="按类型筛选"
            className="btn btn-sm"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as typeof roleFilter)}
          >
            <option value="all">全部分类</option>
            <option value="purchased">仅看购买的</option>
            <option value="byo">仅看自有的</option>
            <option value="imported">仅看导入的</option>
            <option value="exit">用作主/备出口</option>
            <option value="upstream">用作前置中转</option>
          </select>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button
            type="button"
            className={`btn btn-sm${sortByLatency ? ' btn-cyan' : ''}`}
            onClick={() => setSortByLatency((v) => !v)}
            title="按实测延迟从低到高排序"
          >
            {sortByLatency ? '✓ 按延迟排序' : '按延迟排序'}
          </button>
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
                background: viewMode === 'list' ? 'var(--cyan-soft)' : 'transparent',
                color: viewMode === 'list' ? 'var(--cyan)' : 'var(--ink-3)',
                fontWeight: 600,
              }}
              onClick={() => setViewMode('list')}
            >
              列表
            </button>
            <button
              type="button"
              className="btn-sm"
              style={{
                border: 0,
                background: viewMode === 'card' ? 'var(--cyan-soft)' : 'transparent',
                color: viewMode === 'card' ? 'var(--cyan)' : 'var(--ink-3)',
                fontWeight: 600,
              }}
              onClick={() => setViewMode('card')}
            >
              卡片
            </button>
          </div>
        </div>
      </div>

      {visible.length === 0 && (hasActiveFilter || proxies.length === 0) ? (
        <div className="surface-card" style={{ padding: 48, textAlign: 'center', color: 'var(--ink-3)' }}>
          {proxies.length === 0
            ? '暂无代理节点。可点击右上角「购买托管 IP」「添加自有代理」或「从本机 Clash 导入」。'
            : '当前筛选条件下无匹配代理节点。'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {groupedVisible.map((group) => {
            const collapsed = Boolean(collapsedGroups[group.key]);
            const quickAction =
              group.key === 'purchased'
                ? { label: '＋ 购买托管 IP', onClick: onOpenPurchase, className: 'btn btn-sm btn-cta' }
                : group.key === 'byo'
                  ? { label: '＋ 添加自有代理', onClick: onOpenCreate, className: 'btn btn-sm' }
                  : { label: '从本机 Clash 导入', onClick: () => void openClashImport(), className: 'btn btn-sm' };
            return (
              <section
                key={group.key}
                aria-label={`${group.title}代理分组`}
                style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    padding: '8px 12px',
                    borderRadius: 10,
                    background: 'var(--bg-surface-soft)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => toggleGroupCollapsed(group.key)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      border: 0,
                      background: 'transparent',
                      padding: 0,
                      cursor: 'pointer',
                      color: 'var(--ink-1)',
                    }}
                  >
                    <span className="mono" style={{ fontSize: 12, color: 'var(--ink-3)', width: 12 }}>
                      {collapsed ? '▸' : '▾'}
                    </span>
                    <span style={{ fontSize: 14, fontWeight: 700 }}>{group.title}</span>
                    <span className="badge badge-muted mono" style={{ fontSize: 11 }}>
                      {group.items.length} 条
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{group.subtitle}</span>
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {group.items.length > 0 && !batchProbing && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleBatchProbe(group.items.map((v) => v.px))}
                      >
                        测速本组 ({group.items.length})
                      </button>
                    )}
                    <button type="button" className={quickAction.className} onClick={quickAction.onClick}>
                      {quickAction.label}
                    </button>
                  </div>
                </div>

                {!collapsed &&
                  (group.items.length === 0 ? (
                    <div
                      className="surface-card"
                      style={{
                        padding: '18px 16px',
                        textAlign: 'center',
                        color: 'var(--ink-3)',
                        fontSize: 12.5,
                      }}
                    >
                      {group.emptyHint}
                    </div>
                  ) : viewMode === 'list' ? (
                    renderProxyTable(group.items)
                  ) : (
                    renderProxyCards(group.items)
                  ))}
              </section>
            );
          })}
        </div>
      )}

      {clashModalOpen && (() => {
        const q = clashSearch.trim().toLowerCase();
        const filteredClashNodes = clashNodes.filter((n) => {
          if (!q) return true;
          return `${n.name} ${n.type}`.toLowerCase().includes(q);
        });
        const allFilteredSelected =
          filteredClashNodes.length > 0 && filteredClashNodes.every((n) => selectedClashNames.has(n.name));
        const someFilteredSelected =
          !allFilteredSelected && filteredClashNodes.some((n) => selectedClashNames.has(n.name));
        const unsyncedFilteredNodes = filteredClashNodes.filter((n) => {
          const existing = findExistingClashProxy(proxies, n.name);
          return !existing?.hasSecret;
        });
        const selectedNodes = clashNodes.filter((n) => selectedClashNames.has(n.name));
        const batchPlan = planClashBatchImport(selectedNodes, proxies, { skipSynced: skipSyncedClash });

        const toggleNodeSelected = (name: string) => {
          if (clashBatchImporting) return;
          setSelectedClashNames((prev) => {
            const next = new Set(prev);
            if (next.has(name)) {
              next.delete(name);
            } else {
              next.add(name);
            }
            return next;
          });
        };

        const toggleSelectAllFiltered = () => {
          if (clashBatchImporting) return;
          setSelectedClashNames((prev) => {
            const next = new Set(prev);
            if (allFilteredSelected) {
              for (const n of filteredClashNodes) next.delete(n.name);
            } else {
              for (const n of filteredClashNodes) next.add(n.name);
            }
            return next;
          });
        };

        const selectOnlyUnsynced = () => {
          if (clashBatchImporting) return;
          setSelectedClashNames(new Set(unsyncedFilteredNodes.map((n) => n.name)));
        };

        return (
          <div
            className="overlay-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="从本机 Clash 导入节点"
            onClick={() => {
              if (!clashBatchImporting) setClashModalOpen(false);
            }}
          >
            <div
              className="glass-panel modal-card"
              style={{ maxWidth: 600, width: '92vw', maxHeight: '82vh', display: 'flex', flexDirection: 'column', gap: 12 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>从本机 Clash 导入节点</h2>
                  <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 3 }}>
                    导入时会将单节点配置经 AES-256-GCM 信封加密存至云端，支持批量多选、全选与导入后自动去重。
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={clashBatchImporting}
                  onClick={() => setClashModalOpen(false)}
                >
                  ×
                </button>
              </div>

              <input
                type="search"
                className="input"
                placeholder="搜索 Clash 节点名称或协议类型…"
                value={clashSearch}
                disabled={clashBatchImporting}
                onChange={(e) => setClashSearch(e.target.value)}
              />

              {!clashLoading && clashNodes.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-surface-soft)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: clashBatchImporting ? 'not-allowed' : 'pointer', fontWeight: 600 }}>
                      <input
                        type="checkbox"
                        checked={allFilteredSelected}
                        disabled={clashBatchImporting || filteredClashNodes.length === 0}
                        ref={(el) => {
                          if (el) el.indeterminate = someFilteredSelected;
                        }}
                        onChange={toggleSelectAllFiltered}
                      />
                      全选 ({filteredClashNodes.length})
                    </label>
                    {unsyncedFilteredNodes.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={clashBatchImporting}
                        onClick={selectOnlyUnsynced}
                      >
                        仅选未导入 ({unsyncedFilteredNodes.length})
                      </button>
                    )}
                    {selectedClashNames.size > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={clashBatchImporting}
                        onClick={() => setSelectedClashNames(new Set())}
                      >
                        清空选择
                      </button>
                    )}
                  </div>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      color: 'var(--ink-2)',
                      cursor: clashBatchImporting ? 'not-allowed' : 'pointer',
                    }}
                    title="勾选后，已同步过加密配置的同名节点将在批量导入时自动跳过；取消勾选则原位覆盖更新，均不会产生重复节点"
                  >
                    <input
                      type="checkbox"
                      checked={skipSyncedClash}
                      disabled={clashBatchImporting}
                      onChange={(e) => setSkipSyncedClash(e.target.checked)}
                    />
                    跳过已导入（自动去重）
                  </label>
                </div>
              )}

              <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 160, flex: 1 }}>
                {clashLoading ? (
                  <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                    正在读取本机 Clash Verge 订阅节点…
                  </div>
                ) : clashNodes.length === 0 ? (
                  <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                    未读取到本机 Clash 节点，请确认当前电脑已安装 Clash Verge 并已同步订阅。
                  </div>
                ) : filteredClashNodes.length === 0 ? (
                  <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                    没有匹配「{clashSearch.trim()}」的 Clash 节点。
                  </div>
                ) : (
                  filteredClashNodes.map((node) => {
                    const existing = findExistingClashProxy(proxies, node.name);
                    const synced = Boolean(existing?.hasSecret);
                    const checked = selectedClashNames.has(node.name);
                    const busy = importingNodeName === node.name;
                    return (
                      <div
                        key={node.name}
                        className={`surface-card${checked ? ' selected' : ''}`}
                        style={{
                          padding: '9px 12px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          cursor: clashBatchImporting ? 'default' : 'pointer',
                        }}
                        onClick={() => toggleNodeSelected(node.name)}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                          <input
                            type="checkbox"
                            aria-label={`选择节点 ${node.name}`}
                            checked={checked}
                            disabled={clashBatchImporting}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => toggleNodeSelected(node.name)}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {node.name}
                            </div>
                            <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span>{node.type.toUpperCase()}</span>
                              {synced ? (
                                <span className="badge badge-ok" style={{ fontSize: 10 }}>已导入 · 跨机可用</span>
                              ) : existing ? (
                                <span className="badge badge-warn" style={{ fontSize: 10 }}>已存在 · 需同步配置</span>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy || clashBatchImporting}
                          className={`btn btn-sm ${synced ? '' : 'btn-cyan'}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleImportClashNode(node);
                          }}
                        >
                          {busy ? '加密同步中…' : synced ? '更新配置' : '加密导入'}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {!clashLoading && clashNodes.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    paddingTop: 10,
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                    {clashBatchImporting && clashBatchProgress ? (
                      <span>
                        正在加密同步 {clashBatchProgress.done}/{clashBatchProgress.total}…
                      </span>
                    ) : selectedClashNames.size === 0 ? (
                      <span>共 {clashNodes.length} 个节点 · 勾选后可批量导入</span>
                    ) : (
                      <span>
                        已选 <strong style={{ color: 'var(--ink-1)' }}>{selectedClashNames.size}</strong> 个 · 待导入{' '}
                        <strong style={{ color: 'var(--cyan)' }}>{batchPlan.toSync.length}</strong> 个
                        {batchPlan.skipped.length > 0 ? ` · 去重跳过 ${batchPlan.skipped.length} 个` : ''}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {clashBatchImporting ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-warn"
                        onClick={() => {
                          clashBatchCancelledRef.current = true;
                        }}
                      >
                        停止导入 ({clashBatchProgress?.done ?? 0}/{clashBatchProgress?.total ?? 0})
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-cyan"
                        disabled={selectedClashNames.size === 0}
                        onClick={() => void handleBatchImportClashNodes()}
                      >
                        {selectedClashNames.size === 0
                          ? '批量加密导入'
                          : batchPlan.toSync.length === 0
                            ? `去重跳过已导入 (${batchPlan.skipped.length})`
                            : `批量加密导入 (${batchPlan.toSync.length})`}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}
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
