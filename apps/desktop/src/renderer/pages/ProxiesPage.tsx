import { useState } from 'react';
import type { ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProxyEditorDialog } from '../components/ProxyEditorDialog.js';
import { toastError, useStore } from '../store.js';
import { proxyTypeLabel } from '../components/proxy-display.js';

const SOURCE_LABELS = { 'spamhaus-zen': 'Spamhaus ZEN', spamcop: 'SpamCop' } as const;

function riskText(health: ProxyHealth): string {
  const risk = health.risk;
  if (!risk) return '风险未检测';
  const overall = { clear: '总体较低', caution: '需注意', high: '高风险', unknown: '总体未确认' }[risk.status];
  const blacklist = { clear: 'DNSBL 未命中', listed: 'DNSBL 命中', unknown: 'DNSBL 未确认' }[risk.blacklistStatus];
  const score = risk.score === undefined ? '' : ` · 风险分 ${Math.round(risk.score * 100)}%`;
  const classification = [
    risk.isDatacenter === undefined ? '类型未知' : risk.isDatacenter ? '数据中心' : '未标记为数据中心',
    risk.isProxy === undefined ? '代理属性未知' : risk.isProxy ? '代理属性已标记' : '代理属性未标记',
  ].join(' · ');
  return `${overall} · ${blacklist}${score} · ${classification}`;
}

export function ProxiesPage() {
  const { proxies, proxyHealth, setProxies } = useStore();
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [copying, setCopying] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<ProxyCredential | 'new' | null>(null);

  const refresh = async () => { setProxies(await window.shadowedge.api['proxy:list'](undefined)); };
  const importBulk = async () => {
    if (!importText.trim()) return;
    setImporting(true);
    try {
      const saved = await window.shadowedge.api['proxy:importBulk']({ text: importText, format: 'line' });
      useStore.getState().toast('info', `已导入 ${saved.length} 个代理`);
      setImportText('');
      await refresh();
    } catch (error) { toastError(error); }
    finally { setImporting(false); }
  };
  const check = async (id: string) => {
    setChecking((prev) => ({ ...prev, [id]: true }));
    try { await window.shadowedge.api['proxy:check'](id); }
    catch (error) { toastError(error); }
    finally { setChecking((prev) => ({ ...prev, [id]: false })); }
  };
  const remove = async (proxy: ProxyCredential) => {
    if (!window.confirm(`确定删除代理「${proxy.label}」吗？`)) return;
    try { await window.shadowedge.api['proxy:delete'](proxy.id); await refresh(); }
    catch (error) { toastError(error); }
  };
  const duplicate = async (proxy: ProxyCredential) => {
    setCopying((prev) => ({ ...prev, [proxy.id]: true }));
    try {
      const password = await window.shadowedge.api['proxy:revealSecret'](proxy.id);
      await window.shadowedge.api['proxy:upsert']({ ...proxy, id: crypto.randomUUID(), label: `${proxy.label} 副本`, password });
      await refresh();
    } catch (error) { toastError(error); }
    finally { setCopying((prev) => ({ ...prev, [proxy.id]: false })); }
  };

  const healthyCount = Object.values(proxyHealth).filter((health) => health.reachable).length;
  const riskyCount = Object.values(proxyHealth).filter((health) => health.risk?.status === 'high' || health.risk?.status === 'caution').length;

  return (
    <div className="content-container">
      <PageHeader eyebrow="NETWORK RESOURCES" title="代理管理"
        description="统一管理网络出口、固定链路与备用线路，持续掌握连接质量和风险状态。"
        actions={<button type="button" className="button primary" onClick={() => setEditor('new')}><Icon name="plus" size={15} />新建代理</button>} />

      <section className="stats-grid three" aria-label="代理概览">
        <div className="stat-card"><div className="stat-icon"><Icon name="globe" size={19} /></div><div><div className="stat-value">{proxies.length}</div><div className="stat-label">代理线路</div></div></div>
        <div className="stat-card"><div className="stat-icon green"><Icon name="activity" size={19} /></div><div><div className="stat-value">{healthyCount}</div><div className="stat-label">最近检测可用</div></div></div>
        <div className="stat-card"><div className="stat-icon amber"><Icon name="alert" size={19} /></div><div><div className="stat-value">{riskyCount}</div><div className="stat-label">需要关注风险</div></div></div>
      </section>

      <section className="surface-card import-card">
        <div className="section-heading"><div><h3 className="section-title">批量导入</h3><p className="section-description">每行一个代理，导入后可逐条进行健康检查。</p></div><Icon name="upload" size={18} /></div>
        <div className="import-body">
          <textarea className="textarea code-input" value={importText} onChange={(event) => setImportText(event.target.value)} rows={3}
            aria-label="批量导入代理" placeholder={'socks5://user:pass@1.2.3.4:1080\nhttp://5.6.7.8:8080'} />
          <div className="import-side"><div className="form-hint">支持 SOCKS5 / HTTP<br />可包含用户名与密码</div><button type="button" className="button primary" onClick={() => void importBulk()} disabled={importing || !importText.trim()}>{importing ? '导入中…' : '导入代理'}</button></div>
        </div>
      </section>

      <section className="resource-section">
        <div className="section-heading external"><div><h3 className="section-title">代理线路</h3><p className="section-description">前置代理由每个环境独立配置</p></div><span className="count-badge">{proxies.length}</span></div>
        {proxies.length === 0 ? (
          <div className="surface-card empty-state compact"><div className="empty-icon"><Icon name="globe" size={23} /></div><h3>暂无代理线路</h3><p>暂无代理。批量导入后可在此处做健康检查。</p></div>
        ) : (
          <div className="proxy-list">{proxies.map((proxy) => {
            const health = proxyHealth[proxy.id];
            const riskTone = health?.risk?.status === 'high' ? 'danger' : health?.risk?.status === 'caution' || health?.risk?.status === 'unknown' ? 'warning' : '';
            return (
              <article key={proxy.id} className="surface-card proxy-card">
                <div className="proxy-card-main">
                  <div className="resource-icon"><Icon name="globe" size={18} /></div>
                  <div className="proxy-identity"><div className="proxy-name-row"><strong>{proxy.label}</strong><span className="type-badge">{proxy.provider === 'clash-verge' ? proxyTypeLabel(proxy) ?? '节点' : proxy.protocol.toUpperCase()}</span></div>
                    <div className="proxy-address">{proxy.provider === 'clash-verge' ? 'Clash Verge · 独立线路' : `${proxy.host}:${proxy.port}${proxy.username ? ' · 已认证' : ''}`}</div>
                  </div>
                  <span className={`status-pill ${health ? health.reachable ? 'success' : 'danger' : ''}`}><span className="status-dot" />{health ? health.reachable ? '连接可用' : '连接异常' : '尚未检测'}</span>
                  <div className="proxy-actions">
                    <button type="button" className="button small" onClick={() => void check(proxy.id)} disabled={checking[proxy.id]}><Icon name="activity" size={12} />{checking[proxy.id] ? '检测中…' : '健康检查'}</button>
                    {proxy.provider !== 'clash-verge' && <>
                      <button type="button" className="button small" disabled={copying[proxy.id]} onClick={() => void duplicate(proxy)}>{copying[proxy.id] ? '复制中…' : '复制'}</button>
                      <button type="button" className="button small" onClick={() => setEditor(proxy)}>编辑</button>
                    </>}
                    <button type="button" className="icon-button danger" aria-label="删除" title="删除代理" onClick={() => void remove(proxy)}><Icon name="trash" size={14} /></button>
                  </div>
                </div>
                {health && <div className={`health-details ${health.reachable ? '' : 'danger'}`}>
                  {health.reachable ? <>
                    <div className="health-primary"><Icon name="check" size={14} /><strong>出口 {health.exitIp}</strong>{health.geo && <span>{health.geo.country} {health.geo.city ?? ''} · {health.geo.timezone ?? ''}</span>}{health.latencyMs !== undefined && <span className="latency">{health.latencyMs} ms</span>}</div>
                    <div className={`risk-line ${riskTone}`}>{riskText(health)}</div>
                    {health.risk && <div className="health-meta">{health.risk.sources.map((source) => `${SOURCE_LABELS[source.id]}：${source.status === 'clear' ? '未命中' : source.status === 'listed' ? '命中' : '未确认'}`).join(' · ')}</div>}
                    {health.cache && <div className="health-meta">{health.cache.hit ? '缓存结果' : '实时结果'} · 缓存到期 {new Date(health.cache.expiresAt).toLocaleTimeString()}</div>}
                  </> : <div className="health-primary"><Icon name="alert" size={14} /><strong>不可达</strong>{health.error && <span>{health.error}</span>}</div>}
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
