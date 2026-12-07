import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProxyEditorDialog } from '../components/ProxyEditorDialog.js';
import { errorMessage, toastError, useStore } from '../store.js';
import { proxyTypeLabel } from '../components/proxy-display.js';
import { filterProxies, parseProxyStatusFilter, type ProxyStatusFilter } from './proxy-filters.js';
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
  const { proxies, proxyHealth, setProxies, setProxyHealth } = useStore();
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
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<ProxyStatusFilter>('all');
  const searchRef = useRef<HTMLInputElement>(null);
  const proxyCardRefs = useRef(new Map<string, HTMLElement>());
  const locateTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [locatedProxyId, setLocatedProxyId] = useState<string>();
  const proxyFocus = useStore((state) => state.proxyFocus);

  useEffect(() => () => {
    if (locateTimer.current) clearTimeout(locateTimer.current);
  }, []);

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
      useStore.getState().toast('info', `已导入 ${saved.length} 个代理，可点击“全量检测”验证可用性`, { source: 'proxies' });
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
        `全量检测完成：可用 ${available}，不可用 ${unavailable}，检测失败 ${failed}`, { source: 'proxies' });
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
  const remove = async (proxy: ProxyCredential) => {
    if (!window.confirm(`确定删除代理「${proxy.label}」吗？`)) return;
    try { await window.shadowedge.api['proxy:delete'](proxy.id); await refresh(); }
    catch (error) { toastError(error, { source: 'proxies' }); }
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

  const currentHealth = proxies.flatMap((proxy) => proxyHealth[proxy.id] ? [proxyHealth[proxy.id]!] : []);
  const healthyCount = currentHealth.filter((health) => health.reachable).length;
  const riskyCount = currentHealth.filter((health) => health.risk?.status === 'high' || health.risk?.status === 'caution').length;
  const anyChecking = batchChecking || Object.values(checking).some(Boolean);
  const hasFilters = keyword.trim().length > 0 || statusFilter !== 'all';
  const usageByProxy = useMemo(() => summarizeProxyUsage(profiles, proxies), [profiles, proxies]);
  const visibleProxies = filterProxies(
    proxies, proxyHealth, { keyword, status: statusFilter }, usageByProxy,
  );
  const resetFilters = () => {
    if (keyword !== '') setKeyword('');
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
  }, [proxyFocus, proxies, keyword, statusFilter]);

  return (
    <div className="content-container">
      <PageHeader eyebrow="NETWORK RESOURCES" title="代理管理"
        description="统一管理网络出口、固定链路与备用线路，持续掌握连接质量和风险状态。"
        actions={<>
          <button type="button" className="button" aria-label="全量检测全部代理" onClick={() => void checkAll()}
            disabled={proxies.length === 0 || anyChecking}>
            <Icon name="activity" size={15} />{batchChecking && batchProgress
              ? `全量检测中… ${batchProgress.done}/${batchProgress.total}`
              : '全量检测'}
          </button>
          <button type="button" className="button primary" onClick={() => setEditor('new')}><Icon name="plus" size={15} />新建代理</button>
        </>} />

      <section className="stats-grid three" aria-label="代理概览">
        <div className="stat-card"><div className="stat-icon"><Icon name="globe" size={19} /></div><div><div className="stat-value">{proxies.length}</div><div className="stat-label">代理线路</div></div></div>
        <div className="stat-card"><div className="stat-icon green"><Icon name="activity" size={19} /></div><div><div className="stat-value">{currentHealth.length === 0 ? '—' : healthyCount}</div><div className="stat-label">最近检测可用</div></div></div>
        <div className="stat-card"><div className="stat-icon amber"><Icon name="alert" size={19} /></div><div><div className="stat-value">{currentHealth.length === 0 ? '—' : riskyCount}</div><div className="stat-label">需要关注风险</div></div></div>
      </section>

      <section className="surface-card import-card">
        <div className="section-heading"><div><h3 className="section-title">批量导入</h3><p className="section-description">每行一个代理，导入后可点击“全量检测”验证全部线路。</p></div><Icon name="upload" size={18} /></div>
        <div className="import-body">
          <textarea className="textarea code-input" value={importText} onChange={(event) => setImportText(event.target.value)} rows={3}
            aria-label="批量导入代理" placeholder={'socks5://user:pass@1.2.3.4:1080\nhttp://5.6.7.8:8080'} />
          <div className="import-side"><div className="form-hint">支持 SOCKS5 / HTTP<br />可包含用户名与密码</div><button type="button" className="button primary" onClick={() => void importBulk()} disabled={importing || !importText.trim()}>{importing ? '导入中…' : '导入代理'}</button></div>
        </div>
      </section>

      <section className="resource-section">
        <div className="section-heading external"><div><h3 className="section-title">代理线路</h3><p className="section-description">前置代理由每个环境独立配置</p></div><div className="proxy-section-summary">
          {batchChecking && batchProgress && <span className="form-hint" role="status">已完成 {batchProgress.done}/{batchProgress.total} 条，结束后统一汇总…</span>}
          <span className="count-badge">{proxies.length}</span>
        </div></div>
        {proxies.length > 0 && <div className="proxy-filter-bar" role="search" aria-label="筛选代理线路">
          <div className="search-field"><Icon name="search" size={14} /><input ref={searchRef} className="input" aria-label="搜索代理"
            maxLength={200} placeholder="搜索线路、协议或绑定环境…" value={keyword}
            onChange={(event) => setKeyword(event.target.value)} /></div>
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
        {proxies.length === 0 ? (
          <div className="surface-card empty-state compact"><div className="empty-icon"><Icon name="globe" size={23} /></div><h3>暂无代理线路</h3><p>新建或批量导入代理后，可在此处做全量检测。</p></div>
        ) : visibleProxies.length === 0 ? (
          <div className="surface-card empty-state compact"><div className="empty-icon"><Icon name="search" size={23} /></div><h3>没有匹配的代理线路</h3><p>试试其他名称、主机或检测状态。</p><button type="button" className="button small" onClick={resetFilters}>清除筛选</button></div>
        ) : (
          <div className="proxy-list">{visibleProxies.map((proxy) => {
            const health = proxyHealth[proxy.id];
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
            return (
              <article key={proxy.id} ref={(element) => {
                if (element) proxyCardRefs.current.set(proxy.id, element);
                else proxyCardRefs.current.delete(proxy.id);
              }} tabIndex={-1} className="surface-card proxy-card" data-proxy-id={proxy.id}
                data-located={locatedProxyId === proxy.id ? 'true' : undefined}>
                <div className="proxy-card-main">
                  <div className="resource-icon"><Icon name="globe" size={18} /></div>
                  <div className="proxy-identity"><div className="proxy-name-row"><strong>{proxy.label}</strong><span className="type-badge">{proxy.provider === 'clash-verge' ? proxyTypeLabel(proxy) ?? '节点' : proxy.protocol.toUpperCase()}</span></div>
                    <div className="proxy-address">{proxy.provider === 'clash-verge' ? 'Clash Verge · 独立线路' : `${proxy.host}:${proxy.port}${proxy.username ? ' · 已认证' : ''}`}</div>
                    <div className={`proxy-usage${environmentNames.length === 0 ? ' unused' : ''}`} title={usageTitle}>
                      <Icon name="layers" size={10} /><span>{usageText}</span>
                    </div>
                  </div>
                  <span className={`status-pill ${health ? health.reachable ? 'success' : 'danger' : ''}`}><span className="status-dot" />{health ? health.reachable ? '连接可用' : '连接异常' : '尚未检测'}</span>
                  <div className="proxy-actions">
                    <button type="button" className="button small" aria-label={`全量检测 ${proxy.label}`} onClick={() => void check(proxy.id)} disabled={checking[proxy.id] || batchChecking}><Icon name="activity" size={12} />{checking[proxy.id] ? '检测中…' : health && !health.reachable ? '重新检测' : '全量检测'}</button>
                    {proxy.provider !== 'clash-verge' && <>
                      <button type="button" className="button small" disabled={copying[proxy.id]} onClick={() => void duplicate(proxy)}>{copying[proxy.id] ? '复制中…' : '复制'}</button>
                      <button type="button" className="button small" onClick={() => setEditor(proxy)}>编辑</button>
                    </>}
                    <button type="button" className="icon-button danger" aria-label="删除" title="删除代理" onClick={() => void remove(proxy)}><Icon name="trash" size={14} /></button>
                  </div>
                </div>
                {checkErrors[proxy.id] && <div className="health-details danger" role="alert">
                  <div className="health-primary"><Icon name="alert" size={14} /><strong>检测失败</strong><span>{checkErrors[proxy.id]}</span></div>
                </div>}
                {health && <div className={`health-details ${health.reachable ? '' : 'danger'}`}>
                  {health.reachable ? <>
                    <div className="health-primary"><Icon name="check" size={14} /><strong>出口 {health.exitIp}</strong>{health.geo && <span>{health.geo.country} {health.geo.city ?? ''} · {health.geo.timezone ?? ''}</span>}</div>
                    <div className={`risk-line ${riskTone}`}>{riskText(health)}</div>
                    {health.risk && <div className="health-meta">{health.risk.sources.map((source) => `${SOURCE_LABELS[source.id]}：${source.status === 'clear' ? '未命中' : source.status === 'listed' ? '命中' : '未确认'}`).join(' · ')}</div>}
                    <div className="health-meta">最近检测 · {formatCheckedAt(health.checkedAt)}</div>
                    {health.cache && <div className="health-meta">{health.cache.hit ? '缓存结果' : '实时结果'} · 缓存到期 {new Date(health.cache.expiresAt).toLocaleTimeString()}</div>}
                  </> : <>
                    <div className="health-primary"><Icon name="alert" size={14} /><strong>不可达</strong>{health.error && <span>{health.error}</span>}</div>
                    <div className="health-meta">最近检测 · {formatCheckedAt(health.checkedAt)}</div>
                  </>}
                </div>}
              </article>
            );
          })}</div>
        )}
      </section>
      {editor && <ProxyEditorDialog proxy={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} onSaved={refresh} />}
    </div>
  );
}
