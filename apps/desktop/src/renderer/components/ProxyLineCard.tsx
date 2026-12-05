import type { ProfileProxyStatus, ProxyCredential, ProxyHealth } from '@shadowedge/core';
import { DIRECT_PROXY_ID, LOCAL_BACKUP_PROXY_ID } from '@shadowedge/core/proxy';
import { proxyEndpointLabel, proxyNameLabel } from './proxy-display.js';

interface Props {
  kind: 'primary' | 'backup';
  proxyId: string;
  proxy?: ProxyCredential;
  proxies: ProxyCredential[];
  upstreamId?: string;
  health?: ProxyHealth;
  upstreamHealth?: ProxyHealth;
  route?: ProfileProxyStatus;
  checking: boolean;
}

function HealthBadge({ health, checking, chain = false }: {
  health?: ProxyHealth;
  checking: boolean;
  chain?: boolean;
}) {
  const state = checking ? 'checking' : !health ? 'unknown' : health.reachable ? 'healthy' : 'failed';
  const label = checking
    ? '检测中'
    : !health
      ? '尚未检测'
      : health.reachable
        ? chain ? '链路可用' : '可用'
        : chain ? '链路不可用' : '不可用';
  return <span className="proxy-health-badge" data-state={state} title={health?.error}>{label}</span>;
}

function Hop({ label, name, endpoint, health, checking }: {
  label: '前置' | '出口';
  name: string;
  endpoint: string;
  health?: ProxyHealth;
  checking: boolean;
}) {
  return (
    <div className="proxy-hop">
      <span className="proxy-hop-label">{label}</span>
      <div className="proxy-hop-copy">
        <strong title={name}>{name}</strong>
        <span title={endpoint}>{endpoint}</span>
      </div>
      {label === '前置' && <HealthBadge health={health} checking={checking} />}
    </div>
  );
}

function effectiveLabel(kind: Props['kind'], route?: ProfileProxyStatus): string {
  if (kind === 'primary') {
    return route?.active === 'backup' || route?.active === 'unavailable' ? '当前未生效' : '默认出口';
  }
  if (route?.active === 'backup') return '当前生效';
  if (route?.routes.some((item) => item.active === 'backup')) return '部分域名生效';
  return '备用待命';
}

export function ProxyLineCard({
  kind, proxyId, proxy, proxies, upstreamId, health, upstreamHealth, route, checking,
}: Props) {
  const local = proxyId === LOCAL_BACKUP_PROXY_ID;
  const direct = proxyId === DIRECT_PROXY_ID;
  const upstream = upstreamId && upstreamId !== LOCAL_BACKUP_PROXY_ID
    ? proxies.find((item) => item.id === upstreamId)
    : undefined;
  const upstreamMissing = Boolean(upstreamId && upstreamId !== LOCAL_BACKUP_PROXY_ID && !upstream);
  const title = kind === 'primary' ? '主线路' : '备用线路';
  const exitName = direct ? '宿主机直连' : local ? '本地代理' : proxy ? proxyNameLabel(proxy) : '代理凭据不可用';
  const exitEndpoint = direct ? '不经过自定义代理' : local ? '系统自动发现' : proxy ? proxyEndpointLabel(proxy) : '请重新选择代理';
  const upstreamName = upstreamId === LOCAL_BACKUP_PROXY_ID
    ? '本地代理'
    : upstream ? proxyNameLabel(upstream) : '前置代理不可用';
  const upstreamEndpoint = upstreamId === LOCAL_BACKUP_PROXY_ID
    ? '系统自动发现'
    : upstream ? proxyEndpointLabel(upstream) : '请重新选择前置';

  return (
    <section className="proxy-line-card" data-kind={kind} aria-label={title}>
      <details className="proxy-line-disclosure">
        <summary className="proxy-line-heading">
          <span className="proxy-line-title">
            <span className="proxy-line-marker" />
            <strong>{title}</strong>
            <span className="proxy-line-name" title={exitName}>{exitName}</span>
            <span className="proxy-effective-badge">{effectiveLabel(kind, route)}</span>
          </span>
          <span className="proxy-line-status">
            {direct
              ? <span className="proxy-health-badge" data-state="unknown">直连</span>
              : <HealthBadge health={health} checking={checking} chain />}
            <span className="proxy-line-chevron" aria-hidden="true">›</span>
          </span>
        </summary>
        <div className="proxy-hops">
          {upstreamId && (
            <>
              <Hop label="前置" name={upstreamName} endpoint={upstreamEndpoint}
                health={upstreamHealth} checking={checking} />
              <div className="proxy-hop-connector" aria-hidden="true"><span />↓</div>
            </>
          )}
          <Hop label="出口" name={exitName} endpoint={exitEndpoint} checking={checking} />
        </div>
      </details>
      {!direct && (upstreamMissing || health?.reachable === false || upstreamHealth?.reachable === false) && (
        <div className="proxy-line-diagnostic" title={health?.error ?? upstreamHealth?.error}>
          {upstreamMissing
            ? '前置配置已失效，请编辑环境重新选择。'
            : upstreamHealth?.reachable === false
              ? `前置异常：${upstreamHealth.error ?? '连接失败'}`
              : `链路异常：${health?.error ?? '连接失败'}`}
        </div>
      )}
    </section>
  );
}
