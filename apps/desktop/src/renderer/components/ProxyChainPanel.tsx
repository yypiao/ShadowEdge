import { useState } from 'react';
import type {
  BrowserProfile,
  ProfileProxyChainStatus,
  ProfileProxyStatus,
  ProxyCredential,
  ProxyHealth,
  ProxyRouteReason,
} from '@shadowedge/core';
import { LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { toastError, useStore } from '../store.js';
import { presentProxyRoute } from './proxy-route-presentation.js';

const REASON_LABELS: Record<ProxyRouteReason, string> = {
  PRIMARY_PROXY_CONNECT_FAILED: '主代理连接失败',
  PRIMARY_PROXY_AUTH_FAILED: '主代理认证失败',
  PRIMARY_TARGET_CONNECT_FAILED: '主代理无法连接目标站点',
  PRIMARY_TARGET_STREAM_FAILED: '主代理传输目标数据时断流',
  PRIMARY_TARGET_TIMEOUT: '主代理连接目标超时',
  BACKUP_PROXY_FAILED: '备用代理连接失败',
};

function maskedHost(host: string): string {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (host.includes(':')) return `${host.slice(0, 4)}…`;
  const labels = host.split('.');
  if (labels.length < 2 || labels[0]!.length <= 3) return host;
  return `${labels[0]!.slice(0, 2)}***.${labels.slice(1).join('.')}`;
}

function healthText(health: ProxyHealth | undefined): string {
  if (!health) return '尚未检查';
  if (!health.reachable) return `最近探测：不可达${health.error ? `：${health.error}` : ''}`;
  return `最近探测：出口 ${health.exitIp ?? '未知'}${health.latencyMs !== undefined ? ` · ${health.latencyMs}ms` : ''}`;
}

interface Props {
  profile: BrowserProfile;
  proxies: ProxyCredential[];
  health: Record<string, ProxyHealth>;
  route?: ProfileProxyStatus;
  onRestart: () => Promise<void>;
}

export function ProxyChainPanel({ profile, proxies, health, route, onRestart }: Props) {
  const [busy, setBusy] = useState<'check' | 'restart' | 'restore' | null>(null);
  const [result, setResult] = useState<ProfileProxyChainStatus | null>(null);
  const primary = proxies.find((proxy) => proxy.id === profile.proxyId);
  const backup = proxies.find((proxy) => proxy.id === profile.backupProxyId);
  if (!primary) return null;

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
      // 丢弃切换前的诊断快照，避免旧备用路由遮住实时 routeChanged 事件。
      setResult(null);
      useStore.getState().toast('info', '已切回主代理；仅新连接换路，既有请求不会被重放');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const activeRoute = route ?? result?.route;
  const primaryHealth = result?.primary ?? health[primary.id];
  const backupHealth = result?.backup ?? (profile.backupProxyId ? health[profile.backupProxyId] : undefined);
  const presentation = activeRoute ? presentProxyRoute(activeRoute, primaryHealth) : undefined;
  const primaryRecovered = presentation?.primaryRecovered === true;
  const routeDetails = activeRoute?.routes.filter((item) => item.active !== 'primary') ?? [];

  return (
    <div style={{ marginTop: 8, padding: 9, borderRadius: 6, background: '#f8fafc', fontSize: 11, lineHeight: 1.55 }}>
      <div style={{ color: primaryHealth?.reachable === false ? '#b91c1c' : '#4b5563' }}>
        主：{primary.label} · {maskedHost(primary.host)}:{primary.port} · {healthText(primaryHealth)}
      </div>
      {profile.backupProxyId && (
        <div style={{ color: backupHealth?.reachable === false ? '#b91c1c' : '#4b5563' }}>
          备：{profile.backupProxyId === LOCAL_BACKUP_PROXY_ID
            ? '本地代理 · 系统自动发现'
            : backup ? `${backup.label} · ${maskedHost(backup.host)}:${backup.port}` : '代理凭据不可用'}
          {' '}· {healthText(backupHealth)}
        </div>
      )}
      {primaryRecovered && (
        <div style={{ color: '#166534', marginTop: 4 }}>主代理最近探测可用，可手动切回；只影响新连接，不会重放当前请求。</div>
      )}
      {routeDetails.length > 0 && (
        <div style={{ color: '#9a3412', marginTop: 4 }}>
          <div style={{ color: '#6b7280' }}>当前固定路由记录（健康恢复不会自动换路）：</div>
          {routeDetails.slice(0, 4).map((item) => (
            <div key={`${item.scope}-${item.host ?? 'profile'}`}>
              {item.host ?? '整个环境'} · {item.reason ? REASON_LABELS[item.reason] : '路由已切换'}
              {item.backupExitIp ? ` · 备用出口 ${item.backupExitIp}` : ''}
              {` · 记录于 ${item.changedAt}`}
            </div>
          ))}
          {routeDetails.length > 4 && <div>另有 {routeDetails.length - 4} 个目标使用固定路由</div>}
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, marginTop: 7 }}>
        <button type="button" disabled={busy !== null} onClick={() => void runCheck()}>
          {busy === 'check' ? '检查中…' : '检查完整链路'}
        </button>
        {primaryRecovered && profile.status === 'running' && (
          <button type="button" disabled={busy !== null} onClick={() => void restorePrimary()}>
            {busy === 'restore' ? '确认主链路并切回中…' : '切回主代理'}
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
