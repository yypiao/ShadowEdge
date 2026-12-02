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
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { localProxyRouteLabel, proxyRouteLabel } from './proxy-display.js';
import { presentProxyRoute } from './proxy-route-presentation.js';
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

function healthText(health?: ProxyHealth): string {
  if (!health) return '尚未检查';
  // latencyMs 是包含目标网站响应和风险查询的完整检测耗时，不代表代理网络延迟。
  return health.reachable ? '可用' : '不可用';
}

interface Props {
  profile: BrowserProfile;
  proxies: ProxyCredential[];
  health: Record<string, ProxyHealth>;
  route?: ProfileProxyStatus;
  onRestart: () => Promise<void>;
}

export function ProxyChainPanel({ profile, proxies, health, route, onRestart }: Props) {
  const [busy, setBusy] = useState<'check' | 'restart' | 'restore' | 'route' | null>(null);
  const [result, setResult] = useState<ProfileProxyChainStatus | null>(null);
  const [resourceRoutes, setResourceRoutes] = useState<ProxyResourceRoute[]>([]);
  const [newHost, setNewHost] = useState('');
  const primary = proxies.find((proxy) => proxy.id === profile.proxyId);
  const backup = proxies.find((proxy) => proxy.id === profile.backupProxyId);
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

  if (!profile.proxyId || (!primary && profile.proxyId !== LOCAL_BACKUP_PROXY_ID)) return null;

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
    setResult(checked);
    return checked;
  };
  const runCheck = async () => {
    setBusy('check');
    try {
      const checked = await check();
      useStore.getState().toast(
        checked.primary?.reachable ? 'info' : 'warn',
        checked.primary?.reachable ? '主代理链路可用' : '主代理仍不可用，请检查账号、本地代理或网络',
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
      setResult(null);
      useStore.getState().toast('info', '已清除临时故障路由；固定资源规则保持不变，既有请求不会重放');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const primaryHealth = result?.primary ?? health[profile.proxyId];
  const backupHealth = result?.backup ?? (profile.backupProxyId ? health[profile.backupProxyId] : undefined);
  const presentation = activeRoute ? presentProxyRoute(activeRoute, primaryHealth) : undefined;
  const routeDetails = activeRoute?.routes.filter((item) => item.active !== 'primary') ?? [];
  const temporaryBackups = routeDetails.filter((item) => item.kind === 'temporary-host' && item.active === 'backup');
  const nextPrimaryRetry = temporaryBackups.map((item) => item.retryPrimaryAt).filter((value) => value !== undefined).sort()[0];
  const hasTemporaryRoute = routeDetails.some((item) => item.kind !== 'fixed-resource');
  const primaryRecovered = presentation?.primaryRecovered === true && hasTemporaryRoute;

  return (
    <div style={{ marginTop: 8, padding: 9, borderRadius: 6, background: '#f8fafc', fontSize: 11, lineHeight: 1.55 }}>
      <div style={{ color: primaryHealth?.reachable === false ? '#b91c1c' : '#4b5563' }}>
        主：{profile.proxyId === LOCAL_BACKUP_PROXY_ID
          ? localProxyRouteLabel(proxies, profile.proxyUpstreamId)
          : primary ? proxyRouteLabel(primary, proxies, profile.proxyUpstreamId) : '代理凭据不可用'}
        {' '}· {healthText(primaryHealth)}
      </div>
      {profile.backupProxyId && (
        <div style={{ color: backupHealth?.reachable === false ? '#b91c1c' : '#4b5563' }}>
          备：{profile.backupProxyId === LOCAL_BACKUP_PROXY_ID
            ? localProxyRouteLabel(proxies, profile.backupProxyUpstreamId)
            : backup ? proxyRouteLabel(backup, proxies, profile.backupProxyUpstreamId) : '代理凭据不可用'}
          {' '}· {healthText(backupHealth)}
        </div>
      )}
      {primaryRecovered && (
        <div style={{ color: '#166534', marginTop: 4 }}>主代理最近探测可用，可清除临时路由；固定资源规则不会改变。</div>
      )}
      {activeRoute?.primaryRecovery && (
        <div style={{ color: '#1d4ed8', marginTop: 4 }}>
          全局临时备用中：主代理已连续恢复 {activeRoute.primaryRecovery.consecutiveSuccesses} 次，达到 2 次后自动切回。
        </div>
      )}
      {temporaryBackups.length > 0 && (
        <div style={{ color: '#1d4ed8', marginTop: 4 }}>
          主代理优先 · 仅 {temporaryBackups.length} 个故障域名临时使用备用；2 秒后可重试主代理，首次成功立即切回。
          {nextPrimaryRetry && ` 下次重试：${new Date(nextPrimaryRetry).toLocaleTimeString()}。`}
        </div>
      )}
      {routeDetails.length > 0 && (
        <div style={{ color: '#9a3412', marginTop: 4 }}>
          {routeDetails.slice(0, 4).map((item) => (
            <div key={`${item.kind}-${item.scope}-${item.host ?? 'profile'}`}>
              {item.host ?? '整个环境'} · {item.kind === 'fixed-resource' ? '固定资源' : '临时故障'}
              {item.reason ? ` · ${REASON_LABELS[item.reason]}` : ''}
              {item.retryPrimaryAt ? ` · ${new Date(item.retryPrimaryAt).toLocaleTimeString()} 后优先重试主代理` : ''}
            </div>
          ))}
          {routeDetails.length > 4 && <div>另有 {routeDetails.length - 4} 个目标使用备用路由</div>}
        </div>
      )}
      {profile.backupProxyId && (
        <div style={{ marginTop: 7, borderTop: '1px solid #e5e7eb', paddingTop: 6 }}>
          <div style={{ color: '#4b5563' }}>固定资源分流（按一级 + 二级域名和端口，覆盖其子域名；其它资源仍走主代理）：</div>
          {resourceRoutes.map((item) => (
            <div key={`${item.scheme}-${item.host}-${item.port}`} style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
              <span style={{ flex: 1 }}>{item.host}:{item.port} · {item.source === 'learned' ? `自动学习（${item.evidenceCount} 次证据）` : '手动确认'}</span>
              <button type="button" disabled={busy !== null} onClick={() => void deleteResourceRoute(item)}>删除</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 5, marginTop: 4 }}>
            <input aria-label="固定备用资源主机名" value={newHost} onChange={(event) => setNewHost(event.target.value)}
              placeholder="例如 cdn.example.com" style={{ flex: 1, minWidth: 0 }} />
            <button type="button" disabled={busy !== null || !newHost.trim()} onClick={() => void saveResourceRoute(newHost)}>
              添加固定备用
            </button>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, marginTop: 7 }}>
        <button type="button" disabled={busy !== null} onClick={() => void runCheck()}>
          {busy === 'check' ? '检查中…' : '检查完整链路'}
        </button>
        {primaryRecovered && profile.status === 'running' && (
          <button type="button" disabled={busy !== null} onClick={() => void restorePrimary()}>
            {busy === 'restore' ? '确认主链路并切回中…' : '清除临时路由'}
          </button>
        )}
        {(profile.status === 'running' || profile.status === 'launching') && (
          <button type="button" disabled={busy !== null || profile.status === 'launching'} onClick={() => void checkAndRestart()}>
            {busy === 'restart' ? '检查并重启中…' : '检查并重启'}
          </button>
        )}
      </div>
    </div>
  );
}
