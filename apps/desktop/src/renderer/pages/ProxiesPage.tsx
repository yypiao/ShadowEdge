import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProxyEditorDialog } from '../components/ProxyEditorDialog.js';
import { ProxyBindProfilesDialog } from '../components/ProxyBindProfilesDialog.js';
import { ProxyDeleteConfirmDialog } from '../components/ProxyDeleteConfirmDialog.js';
import { DeviceMarketDialog } from '../components/DeviceMarketDialog.js';
import { errorMessage, toastError, useStore } from '../store.js';
import { proxyLatencyLabel, proxyTypeLabel } from '../components/proxy-display.js';
import {
  filterProxies,
  parseProxySourceFilter,
  parseProxyStatusFilter,
  proxySource,
  proxySourceLabel,
  type ProxySourceFilter,
  type ProxyStatusFilter,
} from './proxy-filters.js';
import { summarizeProxyUsage } from './proxy-usage.js';

const SOURCE_LABELS = { 'spamhaus-zen': 'Spamhaus ZEN', spamcop: 'SpamCop' } as const;

function riskText(health: ProxyHealth): string {
  const risk = health.risk;
  if (!risk) return 'IP 风险尚未检测';
  const overall = { clear: '总体较低', caution: '需注意', high: '高风险', unknown: '总体未确认' }[risk.status];
  const blacklist = { clear: 'DNSBL 未命中', listed: 'DNSBL 命中', unknown: 'DNSBL 未确认' }[risk.blacklistStatus];
  const score = risk.score === undefined ? '' : ` · 风险分 ${Math.round(risk.score * 100)}%`;
  const classification = [
    risk.isDatacenter === undefined ? '类型未知' : risk.isDatacenter ? '数据中心' : '未标记为数据中心',
    risk.isProxy === undefined ? '代理属性未知' : risk.isProxy ? '代理属性已标记' : '代理属性未标记',
  ].join(' · ');
  return `${overall} · ${blacklist}${score} · ${classification}`;
}

function formatCheckedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
}

export function ProxiesPage() {
  const { proxies, proxyHealth, proxyLatency, setProxies, setProfiles, setProxyHealth } = useStore();
  const profiles = useStore((state) => state.profiles);
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [checkErrors, setCheckErrors] = useState<Record<string, string>>({});
  const [batchChecking, setBatchChecking] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number }>();
  const batchPending = useRef<Set<string>>(new Set());
  const [copying, setCopying] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<ProxyCredential | 'new' | null>(null);
  const [bindTarget, setBindTarget] = useState<ProxyCredential | null>(null);
  const [marketOpen, setMarketOpen] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<ProxyCredential[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [keyword, setKeyword] = useState('');
  const [sourceFilter, setSourceFilter] = useState<ProxySourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<ProxyStatusFilter>('all');
  const searchRef = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const proxyCardRefs = useRef(new Map<string, HTMLElement>());
  const locateTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [locatedProxyId, setLocatedProxyId] = useState<string>();
  const proxyFocus = useStore((state) => state.proxyFocus);

  useEffect(() => () => {
    if (locateTimer.current) clearTimeout(locateTimer.current);
  }, []);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (!searchRef.current || editor || document.querySelector('[role="dialog"]')) return;
      if ((!event.metaKey && !event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'f' && key !== 'k') return;
      event.preventDefault();
      searchRef.current.focus();
      searchRef.current.select();
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [editor]);

  useEffect(() => window.shadowedge.on['proxy:health']((health) => {
    if (!batchPending.current.delete(health.proxyId)) return;
    setChecking((prev) => ({ ...prev, [health.proxyId]: false }));
    setCheckErrors((prev) => {
      const next = { ...prev };
      delete next[health.proxyId];
      return next;
    });
    setBatchProgress((prev) => prev ? { ...prev, done: Math.min(prev.total, prev.done + 1) } : prev);
  }), []);

  const refresh = async () => { setProxies(await window.shadowedge.api['proxy:list'](undefined)); };
  const importBulk = async () => {
    if (!importText.trim()) return;
    setImporting(true);
    try {
      const saved = await window.shadowedge.api['proxy:importBulk']({ text: importText, format: 'line' });
      useStore.getState().toast('info', `已导入 ${saved.length} 个代理，可点击“全部检测”验证可用性`, { source: 'proxies' });
      setImportText('');
      await refresh();
    } catch (error) { toastError(error, { source: 'proxies' }); }
    finally { setImporting(false); }
  };
  const check = async (id: string) => {
    setChecking((prev) => ({ ...prev, [id]: true }));
    setCheckErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const health = await window.shadowedge.api['proxy:check'](id);
      setProxyHealth(health);
      if (!health.reachable) {
        const label = proxies.find((proxy) => proxy.id === id)?.label ?? '所选线路';
        useStore.getState().toast('warn', `代理「${label}」当前不可用，可检查线路或更换节点`, {
          source: 'proxies', resource: { type: 'proxy', id },
        });
      }
    } catch (error) {
      setCheckErrors((prev) => ({ ...prev, [id]: errorMessage(error) }));
      toastError(error, { source: 'proxies', resource: { type: 'proxy', id } });
    }
    finally { setChecking((prev) => ({ ...prev, [id]: false })); }
  };
  const checkAll = async () => {
    if (proxies.length === 0 || batchChecking) return;
    const ids = proxies.map((proxy) => proxy.id);
    setBatchChecking(true);
    batchPending.current = new Set(ids);
    setBatchProgress({ done: 0, total: ids.length });
    setChecking((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, true])) }));
    try {
      const results = await window.shadowedge.api['proxy:checkMany']({ proxyIds: ids });
      let available = 0;
      let unavailable = 0;
      let failed = 0;
      const nextErrors: Record<string, string> = {};
      for (const [index, result] of results.entries()) {
        const id = ids[index]!;
        if (result.ok) {
          setProxyHealth(result.value);
          if (result.value.reachable) available += 1;
          else unavailable += 1;
        } else {
          failed += 1;
          nextErrors[id] = result.error.message;
        }
      }
      setCheckErrors(nextErrors);
      const level = unavailable > 0 || failed > 0 ? 'warn' : 'info';
      useStore.getState().toast(level,
        `全部检测完成：可用 ${available}，不可用 ${unavailable}，检测失败 ${failed}`, { source: 'proxies' });
    } catch (error) {
      toastError(error, { source: 'proxies' });
    } finally {
      setChecking((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      setBatchChecking(false);
      batchPending.current.clear();
      setBatchProgress(undefined);
    }
  };
  const confirmRemove = async () => {
    if (deleteTargets.length === 0) return;
    if (deleteTargets.length === 1) {
      const target = deleteTargets[0]!;
      const usage = usageByProxy.get(target.id);
      const environmentCount = usage?.environmentNames.length ?? 0;
      const upstreamCount = usage?.upstreamProxyLabels.length ?? 0;
      const detachedReferences = [
        environmentCount > 0 ? `${environmentCount} 个环境的关联` : '',
        upstreamCount > 0 ? `${upstreamCount} 条旧前置关联` : '',
      ].filter(Boolean).join('、');
      await window.shadowedge.api['proxy:delete'](target.id);
      setProxies(useStore.getState().proxies.filter((proxy) => proxy.id !== target.id));
      useStore.getState().clearProxyHealth(target.id);
      setSelectedIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      if (environmentCount > 0 || upstreamCount > 0) {
        useStore.getState().toast('warn',
          `已删除代理「${target.label}」并解除 ${detachedReferences}；请在下次启动前检查线路`,
          { source: 'proxies' });
      } else {
        useStore.getState().toast('info', `已删除代理「${target.label}」`, { source: 'proxies' });
      }
      if (environmentCount === 0) return;
      try {
        setProfiles(await window.shadowedge.api['profile:list'](undefined));
      } catch (error) {
        toastError(error, { source: 'proxies' });
      }
      return;
    }

    const targets = deleteTargets;
    const results = await window.shadowedge.api['proxy:deleteMany']({
      proxyIds: targets.map((proxy) => proxy.id),
    });
    const succeededIds = new Set<string>();
    const failedTargets: ProxyCredential[] = [];
    const failedMessages: string[] = [];
    for (const [index, result] of results.entries()) {
      const target = targets[index]!;
      if (result.ok) {
        succeededIds.add(target.id);
      } else {
        failedTargets.push(target);
        failedMessages.push(`${target.label}：${result.error.message}`);
      }
    }
    if (succeededIds.size > 0) {
      const detachedEnvs = new Set<string>();
      const detachedUpstreams = new Set<string>();
      for (const id of succeededIds) {
        useStore.getState().clearProxyHealth(id);
        const usage = usageByProxy.get(id);
        for (const name of usage?.environmentNames ?? []) detachedEnvs.add(name);
        for (const label of usage?.upstreamProxyLabels ?? []) detachedUpstreams.add(label);
      }
      setProxies(useStore.getState().proxies.filter((proxy) => !succeededIds.has(proxy.id)));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of succeededIds) next.delete(id);
        return next;
      });
      if (detachedEnvs.size > 0) {
        try {
          setProfiles(await window.shadowedge.api['profile:list'](undefined));
        } catch (error) {
          toastError(error, { source: 'proxies' });
        }
      }
      if (failedTargets.length === 0) {
        const detachedReferences = [
          detachedEnvs.size > 0 ? `${detachedEnvs.size} 个环境的关联` : '',
          detachedUpstreams.size > 0 ? `${detachedUpstreams.size} 条旧前置关联` : '',
        ].filter(Boolean).join('、');
        if (detachedReferences) {
          useStore.getState().toast('warn',
            `已批量删除 ${succeededIds.size} 条代理并解除 ${detachedReferences}；请在下次启动前检查线路`,
            { source: 'proxies' });
        } else {
          useStore.getState().toast('info', `已批量删除 ${succeededIds.size} 条代理`, { source: 'proxies' });
        }
        return;
      }
    }
    setDeleteTargets(failedTargets);
    const prefix = succeededIds.size > 0
      ? `已删除 ${succeededIds.size} 条，仍有 ${failedTargets.length} 条删除失败：`
      : `批量删除失败（${failedTargets.length} 条）：`;
    throw new Error(`${prefix}${failedMessages.slice(0, 3).join('；')}`);
  };
  const duplicate = async (proxy: ProxyCredential) => {
    setCopying((prev) => ({ ...prev, [proxy.id]: true }));
    try {
      const password = await window.shadowedge.api['proxy:revealSecret'](proxy.id);
      await window.shadowedge.api['proxy:upsert']({ ...proxy, id: crypto.randomUUID(), label: `${proxy.label} 副本`, password });
      await refresh();
    } catch (error) { toastError(error, { source: 'proxies' }); }
    finally { setCopying((prev) => ({ ...prev, [proxy.id]: false })); }
  };

  const statusById = useMemo<Record<string, ProxyHealth>>(() => Object.fromEntries(proxies.map((proxy) => [
    proxy.id,
    proxyLatency[proxy.id] ?? proxyHealth[proxy.id],
  ]).filter((entry): entry is [string, ProxyHealth] => entry[1] !== undefined)), [proxies, proxyHealth, proxyLatency]);
  const currentHealth = proxies.flatMap((proxy) => statusById[proxy.id] ? [statusById[proxy.id]!] : []);
  const healthyCount = currentHealth.filter((health) => health.reachable).length;
  const riskyCount = Object.values(proxyHealth)
    .filter((health) => health.risk?.status === 'high' || health.risk?.status === 'caution').length;
  const anyChecking = batchChecking || Object.values(checking).some(Boolean);
  const hasFilters = keyword.trim().length > 0 || sourceFilter !== 'all' || statusFilter !== 'all';
  const usageByProxy = useMemo(() => summarizeProxyUsage(profiles, proxies), [profiles, proxies]);
  const visibleProxies = filterProxies(
    proxies, statusById, { keyword, source: sourceFilter, status: statusFilter }, usageByProxy,
  );
  const selectedProxies = useMemo(
    () => proxies.filter((proxy) => selectedIds.has(proxy.id)),
    [proxies, selectedIds],
  );
  const selectedCount = selectedProxies.length;
  const visibleSelectedCount = visibleProxies.filter((proxy) => selectedIds.has(proxy.id)).length;
  const allVisibleSelected = visibleProxies.length > 0 && visibleSelectedCount === visibleProxies.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;

  useEffect(() => {
    const validIds = new Set(proxies.map((proxy) => proxy.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [proxies]);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const proxy of visibleProxies) next.delete(proxy.id);
      } else {
        for (const proxy of visibleProxies) next.add(proxy.id);
      }
      return next;
    });
  };
  const clearSelection = () => setSelectedIds(new Set());
  const resetFilters = () => {
    if (keyword !== '') setKeyword('');
    if (sourceFilter !== 'all') setSourceFilter('all');
    if (statusFilter !== 'all') setStatusFilter('all');
    searchRef.current?.focus();
  };

  useEffect(() => {
    if (!proxyFocus) return;
    if (!proxies.some((proxy) => proxy.id === proxyFocus.proxyId)) {
      useStore.getState().clearProxyFocus();
      useStore.getState().toast('warn', '要定位的代理线路不存在或已删除', { source: 'proxies' });
      return;
    }

    // 定位是用户从消息中心发起的明确动作，临时清除会隐藏目标的筛选。
    setKeyword('');
    setSourceFilter('all');
    setStatusFilter('all');
    const frame = requestAnimationFrame(() => {
      const card = proxyCardRefs.current.get(proxyFocus.proxyId);
      if (!card) return;
      useStore.getState().clearProxyFocus();
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
      card.focus({ preventScroll: true });
      setLocatedProxyId(proxyFocus.proxyId);
      if (locateTimer.current) clearTimeout(locateTimer.current);
      locateTimer.current = setTimeout(() => {
        setLocatedProxyId((current) => current === proxyFocus.proxyId ? undefined : current);
      }, 4000);
    });
    return () => cancelAnimationFrame(frame);
  }, [proxyFocus, proxies, keyword, sourceFilter, statusFilter]);

  return (
    <div className="content-container">
      <PageHeader eyebrow="NETWORK RESOURCES" title="代理管理"
        description="统一管理网络出口、固定链路与备用线路，持续掌握连接质量和风险状态。"
        actions={<>
          <button type="button" className="button" onClick={() => setMarketOpen(true)}><Icon name="globe" size={15} />购买托管设备 / IP</button>
          <button type="button" className="button primary" onClick={() => setEditor('new')}><Icon name="plus" size={15} />新建代理</button>
        </>} />

      <section className="stats-grid three" aria-label="代理概览">
        <div className="stat-card"><div className="stat-icon"><Icon name="globe" size={19} /></div><div><div className="stat-value">{proxies.length}</div><div className="stat-label">代理线路</div></div></div>
        <div className="stat-card"><div className="stat-icon green"><Icon name="activity" size={19} /></div><div><div className="stat-value">{currentHealth.length === 0 ? '—' : healthyCount}</div><div className="stat-label">最近检测可用</div></div></div>
        <div className="stat-card"><div className="stat-icon amber"><Icon name="alert" size={19} /></div><div><div className="stat-value">{currentHealth.length === 0 ? '—' : riskyCount}</div><div className="stat-label">需要关注风险</div></div></div>
      </section>

      <section className="surface-card import-card">
        <div className="section-heading"><div><h3 className="section-title">批量导入</h3><p className="section-description">每行一个代理，导入后可点击“全部检测”验证全部线路。</p></div><Icon name="upload" size={18} /></div>
        <div className="import-body">
          <textarea className="textarea code-input" value={importText} onChange={(event) => setImportText(event.target.value)} rows={3}
            aria-label="批量导入代理" placeholder={'socks5://user:pass@1.2.3.4:1080\nhttp://5.6.7.8:8080'} />
          <div className="import-side"><div className="form-hint">支持 SOCKS5 / HTTP<br />可包含用户名与密码</div><button type="button" className="button primary" onClick={() => void importBulk()} disabled={importing || !importText.trim()}>{importing ? '导入中…' : '导入代理'}</button></div>
        </div>
      </section>

      <section className="resource-section">
        <div className="section-heading external"><div><h3 className="section-title">代理线路</h3><p className="section-description">前置代理由每个环境独立配置</p></div><div className="proxy-section-summary">
          <button type="button" className="button small" aria-label="全部检测所有线路" onClick={() => void checkAll()}
            disabled={proxies.length === 0 || anyChecking}
            title="逐个检测代理库中的全部线路，不受当前搜索和状态筛选影响">
            <Icon name="activity" size={12} />{batchChecking && batchProgress
              ? `全部检测中… ${batchProgress.done}/${batchProgress.total}`
              : '全部检测'}
          </button>
          {batchChecking && batchProgress && <span className="form-hint" role="status">已完成 {batchProgress.done}/{batchProgress.total} 条，结束后统一汇总…</span>}
          <span className="count-badge">{proxies.length}</span>
        </div></div>
        {proxies.length > 0 && <div className="proxy-filter-bar" role="search" aria-label="筛选代理线路">
          <div className="search-field proxy-search-field"><Icon name="search" size={14} /><input ref={searchRef} className="input" aria-label="搜索代理"
            aria-keyshortcuts="Meta+F Control+F Meta+K Control+K"
            maxLength={200} placeholder="搜索名称、文件名/节点名、IP、端口或绑定环境…" value={keyword}
            title="支持代理名称、Clash 节点名/文件名、IP、IP:端口、检测出口 IP、协议、来源和绑定环境"
            onChange={(event) => setKeyword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              if (keyword) setKeyword('');
              else event.currentTarget.blur();
            }} /><kbd className="search-shortcut" aria-hidden="true">{navigator.platform.includes('Mac') ? '⌘F' : 'Ctrl F'}</kbd></div>
          <select className="select toolbar-select" aria-label="按来源筛选" value={sourceFilter}
            onChange={(event) => setSourceFilter(parseProxySourceFilter(event.target.value))}>
            <option value="all">全部来源</option>
            <option value="clash-verge">本地 Clash</option>
            <option value="manual">手动配置</option>
          </select>
          <select className="select toolbar-select" aria-label="按检测状态筛选" value={statusFilter}
            onChange={(event) => setStatusFilter(parseProxyStatusFilter(event.target.value))}>
            <option value="all">全部状态</option>
            <option value="healthy">连接可用</option>
            <option value="unavailable">连接异常</option>
            <option value="unchecked">尚未检测</option>
          </select>
          {hasFilters && <button type="button" className="button small" onClick={resetFilters}>清除筛选</button>}
          {hasFilters && <span className="proxy-filter-result" role="status" aria-live="polite">匹配 {visibleProxies.length} / {proxies.length} 条</span>}
        </div>}
        {proxies.length > 0 && (visibleProxies.length > 0 || selectedCount > 0) && (
          <div className="selection-bar proxy-selection-bar">
            <label className="check-label">
              <input ref={selectAllRef} aria-label="全选当前代理" type="checkbox"
                checked={allVisibleSelected} disabled={visibleProxies.length === 0}
                onChange={toggleAllVisible} />
              {hasFilters ? `全选当前筛选 (${visibleProxies.length})` : `全选 (${visibleProxies.length})`}
            </label>
            <span className="selection-count" aria-live="polite">已选 {selectedCount} 项</span>
            {selectedCount > 0 && (
              <button type="button" className="selection-text-button" onClick={clearSelection}>清除选择</button>
            )}
            <div className="selection-actions">
              <button type="button" className="button small danger"
                disabled={selectedCount === 0 || anyChecking}
                aria-haspopup="dialog"
                onClick={() => setDeleteTargets(selectedProxies)}>
                <Icon name="trash" size={12} />{`批量删除${selectedCount > 0 ? ` (${selectedCount})` : ''}`}
              </button>
            </div>
          </div>
        )}
        {proxies.length === 0 ? (
          <div className="surface-card empty-state compact"><div className="empty-icon"><Icon name="globe" size={23} /></div><h3>暂无代理线路</h3><p>新建或批量导入代理后，可在此处做全部检测。</p></div>
        ) : visibleProxies.length === 0 ? (
          <div className="surface-card empty-state compact"><div className="empty-icon"><Icon name="search" size={23} /></div><h3>没有匹配的代理线路</h3><p>试试其他名称、文件名/节点名、IP、来源或检测状态。</p><button type="button" className="button small" onClick={resetFilters}>清除筛选</button></div>
        ) : (
          <div className="proxy-list">{visibleProxies.map((proxy) => {
            const health = proxyHealth[proxy.id];
            const statusHealth = statusById[proxy.id];
            const latestIsFull = health === statusHealth;
            const latencyLabel = proxyLatencyLabel(statusHealth);
            const riskTone = health?.risk?.status === 'high' ? 'danger' : health?.risk?.status === 'caution' || health?.risk?.status === 'unknown' ? 'warning' : '';
            const usage = usageByProxy.get(proxy.id);
            const environmentNames = usage?.environmentNames ?? [];
            const upstreamCount = usage?.upstreamProxyLabels.length ?? 0;
            const environmentText = environmentNames.length === 0
              ? '未绑定正常环境'
              : `用于 ${environmentNames.length} 个环境：${environmentNames.join('、')}`;
            const usageText = `${environmentText}${upstreamCount === 0 ? '' : `；另作为 ${upstreamCount} 条线路的前置`}`;
            const usageTitle = upstreamCount === 0
              ? usageText
              : `${usageText}：${usage?.upstreamProxyLabels.join('、')}`;
            const source = proxySource(proxy);
            const selected = selectedIds.has(proxy.id);
            return (
              <article key={proxy.id} ref={(element) => {
                if (element) proxyCardRefs.current.set(proxy.id, element);
                else proxyCardRefs.current.delete(proxy.id);
              }} tabIndex={-1} className="surface-card proxy-card" data-proxy-id={proxy.id}
                data-selected={selected ? 'true' : undefined}
                data-located={locatedProxyId === proxy.id ? 'true' : undefined}>
                <div className="proxy-card-main">
                  <label className="proxy-select"><input aria-label={`选择代理 ${proxy.label}`} type="checkbox" checked={selected} onChange={() => toggleSelected(proxy.id)} /></label>
                  <div className="resource-icon"><Icon name="globe" size={18} /></div>
                  <div className="proxy-identity"><div className="proxy-name-row"><strong>{proxy.label}</strong><span className={`proxy-source-badge ${source === 'clash-verge' ? 'clash' : 'manual'}`}>{proxySourceLabel(proxy)}</span><span className="type-badge">{proxy.provider === 'clash-verge' ? proxyTypeLabel(proxy) ?? '节点' : proxy.protocol.toUpperCase()}</span></div>
                    <div className="proxy-address">{proxy.provider === 'clash-verge' ? 'Clash Verge · 独立线路' : `${proxy.host}:${proxy.port}${proxy.username ? ' · 已认证' : ''}`}</div>
                    <div className={`proxy-usage${environmentNames.length === 0 ? ' unused' : ''}`} title={usageTitle}>
                      <Icon name="layers" size={10} /><span>{usageText}</span>
                    </div>
                  </div>
                  <span className={`status-pill ${statusHealth ? statusHealth.reachable ? 'success' : 'danger' : ''}`}><span className="status-dot" />{statusHealth ? statusHealth.reachable ? '连接可用' : '连接异常' : '尚未检测'}</span>
                  {latencyLabel && <span className={`proxy-latency ${statusHealth?.reachable ? 'success' : 'danger'}`}
                    title={statusHealth ? `最近检测 · ${formatCheckedAt(statusHealth.checkedAt)}` : undefined}>{latencyLabel}</span>}
                  <div className="proxy-actions">
                    <button type="button" className="button small" aria-label={`线路检测 ${proxy.label}`} onClick={() => void check(proxy.id)} disabled={checking[proxy.id] || batchChecking}><Icon name="activity" size={12} />{checking[proxy.id] ? '检测中…' : statusHealth && !statusHealth.reachable ? '重新检测' : '线路检测'}</button>
                    <button type="button" className="button small" onClick={() => setBindTarget(proxy)}>绑定店铺</button>
                    {proxy.provider !== 'clash-verge' && <>
                      <button type="button" className="button small" disabled={copying[proxy.id]} onClick={() => void duplicate(proxy)}>{copying[proxy.id] ? '复制中…' : '复制'}</button>
                      <button type="button" className="button small" onClick={() => setEditor(proxy)}>编辑</button>
                    </>}
                    <button type="button" className="icon-button danger" aria-label="删除" title={environmentNames.length > 0 || upstreamCount > 0 ? '删除并解除使用引用' : '删除代理'}
                      aria-haspopup="dialog" onClick={() => setDeleteTargets([proxy])}><Icon name="trash" size={14} /></button>
                  </div>
                </div>
                {checkErrors[proxy.id] && <div className="health-details danger" role="alert">
                  <div className="health-primary"><Icon name="alert" size={14} /><strong>检测失败</strong><span>{checkErrors[proxy.id]}</span></div>
                </div>}
                {statusHealth?.reachable && latestIsFull && health && <div className="health-details">
                  <>
                    <div className="health-primary"><Icon name="check" size={14} /><strong>出口 {health.exitIp}</strong>{health.geo && <span>{health.geo.country} {health.geo.city ?? ''} · {health.geo.timezone ?? ''}</span>}</div>
                    <div className={`risk-line ${riskTone}`}>{riskText(health)}</div>
                    {health.risk && <div className="health-meta">{health.risk.sources.map((source) => `${SOURCE_LABELS[source.id]}：${source.status === 'clear' ? '未命中' : source.status === 'listed' ? '命中' : '未确认'}`).join(' · ')}</div>}
                    <div className="health-meta">最近检测 · {formatCheckedAt(health.checkedAt)}</div>
                    {health.cache && <div className="health-meta">{health.cache.hit ? '缓存结果' : '实时结果'} · 缓存到期 {new Date(health.cache.expiresAt).toLocaleTimeString()}</div>}
                  </>
                </div>}
                {statusHealth && !statusHealth.reachable && <div className="health-details danger">
                  <>
                    <div className="health-primary"><Icon name="alert" size={14} /><strong>不可达</strong>{statusHealth.error && <span>{statusHealth.error}</span>}</div>
                    <div className="health-meta">最近检测 · {formatCheckedAt(statusHealth.checkedAt)}</div>
                  </>
                </div>}
              </article>
            );
          })}</div>
        )}
      </section>
      {editor && <ProxyEditorDialog proxy={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} onSaved={refresh} />}
      <DeviceMarketDialog open={marketOpen} onClose={() => setMarketOpen(false)} onPurchased={() => void refresh()} />
      {bindTarget && (
        <ProxyBindProfilesDialog
          proxyId={bindTarget.id}
          proxyLabel={bindTarget.label}
          allProfiles={profiles}
          onClose={() => setBindTarget(null)}
          onBound={() => {
            useStore.getState().toast('info', `已为代理「${bindTarget.label}」更新店铺绑定`);
            void refresh();
          }}
        />
      )}
      <ProxyDeleteConfirmDialog
        targets={deleteTargets}
        usageByProxy={usageByProxy}
        onClose={() => setDeleteTargets([])}
        onConfirm={confirmRemove}
      />
    </div>
  );
}
