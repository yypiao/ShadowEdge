import { useEffect, useState } from 'react';
import type {
  BrowserProfile,
  ProfileProxyChainStatus,
  ProfileProxyStatus,
  ProxyCredential,
  ProxyHealth,
  ProxyResourceRoute,
  ProxyRouteReason,
} from '@shadowedge/core';
import { DIRECT_PROXY_ID } from '@shadowedge/core/proxy';
import { getBackupUpstreamIds, getProfileUpstreamIds } from '@shadowedge/core/proxy-chain';
import { Icon } from './Icon.js';
import { ProxyLineCard } from './ProxyLineCard.js';
import { presentConnectionDistribution, presentProxyRoute } from './proxy-route-presentation.js';
import { toastError, useStore } from '../store.js';

const REASON_LABELS: Record<ProxyRouteReason, string> = {
  PRIMARY_PROXY_CONNECT_FAILED: '主代理连接失败',
  PRIMARY_PROXY_AUTH_FAILED: '主代理认证失败',
  PRIMARY_PROXY_GLOBAL_OUTAGE: '主代理全局故障',
  PRIMARY_TARGET_CONNECT_FAILED: '主代理无法连接该目标',
  PRIMARY_TARGET_STREAM_FAILED: '主代理传流中断',
  PRIMARY_TARGET_TIMEOUT: '主代理连接目标超时',
  RESOURCE_REQUIRES_BACKUP: '该资源固定使用备用',
  BACKUP_PROXY_FAILED: '备用代理也不可用',
};

interface Props {
  profile: BrowserProfile;
  proxies: ProxyCredential[];
  health: Record<string, ProxyHealth>;
  route?: ProfileProxyStatus;
  chainResult?: ProfileProxyChainStatus;
  checking?: boolean;
  onChecked?: (result: ProfileProxyChainStatus) => void;
  onRestart: () => Promise<void>;
}

function checkedTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ProxyChainPanel({
  profile, proxies, health, route, chainResult, checking = false, onChecked, onRestart,
}: Props) {
  const [busy, setBusy] = useState<'check' | 'restart' | 'restore' | 'route' | null>(null);
  const [localResult, setLocalResult] = useState<ProfileProxyChainStatus | null>(null);
  const [resourceRoutes, setResourceRoutes] = useState<ProxyResourceRoute[]>([]);
  const [newHost, setNewHost] = useState('');
  const primary = proxies.find((proxy) => proxy.id === profile.proxyId);
  const backup = proxies.find((proxy) => proxy.id === profile.backupProxyId);
  const result = chainResult ?? localResult;
  const activeRoute = route ?? result?.route;
  const fixedSignature = activeRoute?.routes.filter((item) => item.kind === 'fixed-resource')
    .map((item) => `${item.scheme}://${item.host}:${item.port}`).join('|');

  useEffect(() => {
    let current = true;
    void window.shadowedge.api['profile:listProxyResourceRoutes'](profile.id).then((items) => {
      if (current) setResourceRoutes(items);
    }).catch(toastError);
    return () => { current = false; };
  }, [profile.id, fixedSignature]);

  if (!profile.proxyId && !profile.backupProxyId) {
    return <div className="proxy-chain-panel"><div className="proxy-chain-empty">未配置代理 · 当前直连</div></div>;
  }
  const primaryProxyId = profile.proxyId ?? DIRECT_PROXY_ID;

  const loadResourceRoutes = async (): Promise<void> => {
    setResourceRoutes(await window.shadowedge.api['profile:listProxyResourceRoutes'](profile.id));
  };
  const saveResourceRoute = async (host: string, port?: number, scheme?: 'http' | 'https') => {
    setBusy('route');
    try {
      await window.shadowedge.api['profile:upsertProxyResourceRoute']({ profileId: profile.id, host, port, scheme });
      await loadResourceRoutes();
      setNewHost('');
      useStore.getState().toast('info', '已保存固定资源路由；该主机的新连接将直接使用备用代理');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };
  const deleteResourceRoute = async (item: ProxyResourceRoute) => {
    setBusy('route');
    try {
      await window.shadowedge.api['profile:deleteProxyResourceRoute'](item);
      await loadResourceRoutes();
      useStore.getState().toast('info', '已删除固定资源规则；临时全局故障状态不会被误清除');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };
  const check = async (): Promise<ProfileProxyChainStatus> => {
    const checked = await window.shadowedge.api['profile:checkProxyChain'](profile.id);
    setLocalResult(checked);
    onChecked?.(checked);
    return checked;
  };
  const runCheck = async () => {
    setBusy('check');
    try {
      const checked = await check();
      const failed = [
        checked.primary, checked.backup,
        ...(checked.primaryUpstreams ?? (checked.primaryUpstream ? [checked.primaryUpstream] : [])),
        ...(checked.backupUpstreams ?? (checked.backupUpstream ? [checked.backupUpstream] : [])),
      ]
        .some((item) => item?.reachable === false);
      useStore.getState().toast(
        failed ? 'warn' : 'info',
        failed ? '检测完成，存在不可用线路，请查看对应节点原因' : '主备线路及前置节点检测完成',
      );
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };
  const checkAndRestart = async () => {
    setBusy('restart');
    try {
      await check();
      await onRestart();
      useStore.getState().toast('info', '环境已重启，并按最新链路重新选路');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };
  const restorePrimary = async () => {
    setBusy('restore');
    try {
      await window.shadowedge.api['profile:restorePrimaryProxy'](profile.id);
      setLocalResult(null);
      useStore.getState().toast('info', '已切回主代理并清除临时故障路由；固定资源规则保持不变，既有请求不会重放');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const primaryHealth = result?.primary ?? (profile.proxyId ? health[profile.proxyId] : undefined);
  const backupHealth = result?.backup ?? (profile.backupProxyId ? health[profile.backupProxyId] : undefined);
  const primaryUpstreamIds = getProfileUpstreamIds(profile);
  const backupUpstreamIds = getBackupUpstreamIds(profile);
  const primaryUpstreamHealths = primaryUpstreamIds.map((id, index) =>
    result?.primaryUpstreams?.[index] ?? health[id]);
  const backupUpstreamHealths = backupUpstreamIds.map((id, index) =>
    result?.backupUpstreams?.[index] ?? health[id]);
  const presentation = activeRoute ? presentProxyRoute(activeRoute, primaryHealth) : undefined;
  const connectionDistribution = profile.backupProxyId && profile.status === 'running'
    ? presentConnectionDistribution(activeRoute?.connectionStats)
    : undefined;
  const routeDetails = activeRoute?.routes.filter((item) => item.active !== 'primary') ?? [];
  const temporaryBackups = routeDetails.filter((item) => item.kind === 'temporary-host' && item.active === 'backup');
  const nextPrimaryRetry = temporaryBackups.map((item) => item.retryPrimaryAt).filter((value) => value !== undefined).sort()[0];
  const hasTemporaryRoute = routeDetails.some((item) => item.kind !== 'fixed-resource');
  const primaryRecovered = presentation?.primaryRecovered === true && hasTemporaryRoute;
  const disabled = busy !== null || checking;

  return (
    <div className="proxy-chain-panel">
      <div className="proxy-chain-header">
        <div><Icon name="activity" size={13} /><strong>线路状态</strong><span>主代理优先</span></div>
        <button type="button" className="proxy-check-button" disabled={disabled}
          title="完整检测主代理、备用代理及各自前置节点的连通性、出口与风险"
          onClick={() => void runCheck()}>
          <Icon name="activity" size={11} />{busy === 'check' || checking ? '检测中…' : '全量检测线路'}
        </button>
      </div>

      <div className="proxy-line-list">
        <ProxyLineCard kind="primary" proxyId={primaryProxyId} proxy={primary} proxies={proxies}
          upstreamIds={primaryUpstreamIds} health={primaryHealth}
          upstreamHealths={primaryUpstreamHealths}
          route={activeRoute} checking={checking || busy === 'check'} />
        {profile.backupProxyId && (
          <ProxyLineCard kind="backup" proxyId={profile.backupProxyId} proxy={backup} proxies={proxies}
            upstreamIds={backupUpstreamIds} health={backupHealth}
            upstreamHealths={backupUpstreamHealths}
            route={activeRoute} checking={checking || busy === 'check'} />
        )}
      </div>
      {result && <div className="proxy-check-time">检测完成于 {checkedTime(result.checkedAt)}</div>}

      {primaryRecovered ? (
        <div className="proxy-route-notice recovered">主线路已恢复，可切回主线路；固定资源规则不受影响。</div>
      ) : primaryHealth?.reachable === false ? (
        <div className="proxy-route-notice danger">
          主线路检测异常，请检查代理或重新检测。{presentation?.label ? ` ${presentation.label}。` : ''}
        </div>
      ) : presentation?.label ? (
        <div className={`proxy-route-notice ${presentation.tone}`}>{presentation.label}</div>
      ) : null}
      {connectionDistribution && (
        <div className="proxy-connection-stats"
          title="仅统计本次启动后成功建立的新隧道连接，不代表请求数、流量或代理可用率。">
          <span>本次启动新连接</span>
          <strong className="primary">
            主 {connectionDistribution.showPercentages
              ? `${connectionDistribution.primaryPercent}%`
              : connectionDistribution.primary}
          </strong>
          <strong className="backup">
            备 {connectionDistribution.showPercentages
              ? `${connectionDistribution.backupPercent}%`
              : connectionDistribution.backup}
          </strong>
          {connectionDistribution.showPercentages && (
            <span className="proxy-connection-counts">
              主 {connectionDistribution.primary} · 备 {connectionDistribution.backup}
            </span>
          )}
        </div>
      )}
      {routeDetails.length > 0 && (
        <details className="proxy-advanced-details">
          <summary>分流与重试详情 <span>{routeDetails.length} 条</span></summary>
          <div className="proxy-route-detail-list">
            {activeRoute?.primaryRecovery && (
              <div>主代理连续恢复 {activeRoute.primaryRecovery.consecutiveSuccesses} 次，达到 3 次后自动切回。</div>
            )}
            {nextPrimaryRetry && (
              <div>最早下次重试主代理：{new Date(nextPrimaryRetry).toLocaleTimeString()}。</div>
            )}
            {hasTemporaryRoute && (
              <div>临时故障会在冷却后重试主线路，连续 3 次成功后自动切回；固定资源规则单独保留。</div>
            )}
            {routeDetails.map((item) => (
              <div key={`${item.kind}-${item.scope}-${item.host ?? 'profile'}-${item.port ?? 0}-${item.changedAt}`}>
                {item.host ?? '整个环境'} · {item.kind === 'fixed-resource' ? '固定资源' : '临时故障'}
                {item.reason ? ` · ${REASON_LABELS[item.reason]}` : ''}
                {item.retryPrimaryAt ? ` · ${new Date(item.retryPrimaryAt).toLocaleTimeString()} 后优先重试主代理` : ''}
              </div>
            ))}
          </div>
        </details>
      )}

      {profile.backupProxyId && (
        <details className="proxy-advanced-details">
          <summary>固定资源分流 <span>{resourceRoutes.length} 条规则</span></summary>
          <div className="proxy-resource-content">
            <p>按一级 + 二级域名和端口覆盖其子域名，其它资源仍走主代理。</p>
            {resourceRoutes.map((item) => (
              <div className="proxy-resource-route" key={`${item.scheme}-${item.host}-${item.port}`}>
                <span>{item.host}:{item.port} · {item.source === 'learned' ? `自动学习（${item.evidenceCount} 次证据）` : '手动确认'}</span>
                <button type="button" disabled={disabled} onClick={() => void deleteResourceRoute(item)}>删除</button>
              </div>
            ))}
            <div className="proxy-resource-editor">
              <input aria-label="固定备用资源主机名" value={newHost} onChange={(event) => setNewHost(event.target.value)}
                placeholder="例如 cdn.example.com" />
              <button type="button" disabled={disabled || !newHost.trim()} onClick={() => void saveResourceRoute(newHost)}>
                添加固定备用
              </button>
            </div>
          </div>
        </details>
      )}
      {(primaryRecovered || profile.status === 'running' || profile.status === 'launching') && (
        <div className="proxy-chain-actions">
          {primaryRecovered && profile.status === 'running' && (
            <button type="button" disabled={disabled} onClick={() => void restorePrimary()}>
              {busy === 'restore' ? '确认主链路并切回中…' : '清除临时路由'}
            </button>
          )}
          {(profile.status === 'running' || profile.status === 'launching') && (
            <button type="button" disabled={disabled || profile.status === 'launching'} onClick={() => void checkAndRestart()}>
              {busy === 'restart' ? '检查并重启中…' : '检查并重启'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
