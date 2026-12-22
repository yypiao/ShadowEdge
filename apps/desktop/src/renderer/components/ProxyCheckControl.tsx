import { useEffect, useRef, useState } from 'react';
import type { ProxyCheckMode, ProxyHealth } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { errorMessage } from '../store.js';
import { proxyLatencyLabel } from './proxy-display.js';

interface Props {
  /** 同时作为可访问名称，便于区分主代理、备用代理与前置节点。 */
  ariaLabel: string;
  /** 所选链路或草稿字段变化时作废旧结果，避免把旧 IP 的状态套到新配置上。 */
  resetKey: string;
  check: () => Promise<ProxyHealth>;
  latencyCheck?: () => Promise<ProxyHealth>;
  latencyAriaLabel?: string;
  disabled?: boolean;
}

type CheckResult =
  | { kind: 'health'; health: ProxyHealth }
  | { kind: 'error'; message: string };

function riskLabel(health: ProxyHealth): string {
  if (!health.risk) return '风险未确认';
  return {
    clear: '风险较低',
    caution: '风险需注意',
    high: '高风险',
    unknown: '风险未确认',
  }[health.risk.status];
}

function healthText(health: ProxyHealth): string {
  if (!health.reachable) return `连接不可用${health.error ? `：${health.error}` : ''}`;
  const location = [health.geo?.country, health.geo?.city].filter(Boolean).join(' · ');
  const latency = proxyLatencyLabel(health);
  return `可用 · 出口 ${health.exitIp ?? '未获取'}${location ? ` · ${location}` : ''} · ${riskLabel(health)}${latency}`;
}

function latencyText(result: CheckResult): string {
  if (result.kind === 'error') return `延迟检测失败：${result.message}`;
  if (!result.health.reachable) {
    const latency = proxyLatencyLabel(result.health);
    return `连接不可用${latency ? ` · ${latency}` : ''}${result.health.error ? `：${result.health.error}` : ''}`;
  }
  return proxyLatencyLabel(result.health) ?? '代理已连通，但未返回延迟';
}

export function ProxyCheckControl({
  ariaLabel, resetKey, check, latencyCheck, latencyAriaLabel = '延迟检测', disabled = false,
}: Props) {
  const [checking, setChecking] = useState<ProxyCheckMode>();
  const [results, setResults] = useState<Partial<Record<ProxyCheckMode, CheckResult>>>({});
  const requestVersion = useRef(0);
  const runningRef = useRef(false);
  const checkRef = useRef(check);
  const latencyCheckRef = useRef(latencyCheck);
  checkRef.current = check;
  latencyCheckRef.current = latencyCheck;

  useEffect(() => {
    requestVersion.current += 1;
    runningRef.current = false;
    setChecking(undefined);
    setResults({});
  }, [resetKey]);

  const run = async (mode: ProxyCheckMode) => {
    if (runningRef.current) return;
    const operation = mode === 'latency' ? latencyCheckRef.current : checkRef.current;
    if (!operation) return;
    runningRef.current = true;
    const version = ++requestVersion.current;
    setChecking(mode);
    setResults((current) => ({ ...current, [mode]: undefined }));
    try {
      const health = await operation();
      if (requestVersion.current !== version) return;
      setResults((current) => ({ ...current, [mode]: { kind: 'health', health } }));
    } catch (error) {
      if (requestVersion.current !== version) return;
      setResults((current) => ({
        ...current,
        [mode]: { kind: 'error', message: errorMessage(error) },
      }));
    } finally {
      if (requestVersion.current === version) {
        runningRef.current = false;
        setChecking(undefined);
      }
    }
  };

  const result = results.full;
  const latencyResult = results.latency;
  const unhealthy = result?.kind === 'error' ||
    (result?.kind === 'health' && !result.health.reachable);
  const risky = result?.kind === 'health' && result.health.reachable &&
    (result.health.risk?.status === 'high' || result.health.risk?.status === 'caution');
  const messageClass = result?.kind === 'error' || unhealthy
    ? 'danger'
    : risky ? 'warning' : 'success';
  const latencyUnhealthy = latencyResult?.kind === 'error' ||
    (latencyResult?.kind === 'health' && !latencyResult.health.reachable);
  const hasResult = Boolean(result || latencyResult);

  return (
    <div className="proxy-check-control">
      {latencyCheck && <button
        type="button"
        className="button small proxy-check-trigger"
        aria-label={latencyAriaLabel}
        aria-busy={checking === 'latency'}
        disabled={disabled || checking !== undefined}
        title={disabled ? '请先选择或填写有效代理' : '通过真实代理链路请求测试地址，仅检测连通延迟'}
        onClick={() => void run('latency')}
      >
        {checking === 'latency'
          ? <span className="loading-spinner proxy-check-spinner" aria-hidden="true" />
          : <Icon name="activity" size={12} />}
        {checking === 'latency' ? '测速中…' : '延迟检测'}
      </button>}
      <button
        type="button"
        className="button small proxy-check-trigger"
        aria-label={ariaLabel}
        aria-busy={checking === 'full'}
        disabled={disabled || checking !== undefined}
        title={disabled ? '请先选择或填写有效代理' : '完整检测连通性、出口 IP、地区与 IP 风险'}
        onClick={() => void run('full')}
      >
        {checking === 'full'
          ? <span className="loading-spinner proxy-check-spinner" aria-hidden="true" />
          : <Icon name="activity" size={12} />}
        {checking === 'full' ? '检测中…' : unhealthy ? '重新检测' : '全量检测'}
      </button>
      {checking && <span className="proxy-check-message pending" role="status">
        {checking === 'latency' ? '正在测试真实链路延迟…' : '正在探测完整链路，可能需要数十秒…'}
      </span>}
      {!checking && !hasResult && <span className="proxy-check-scope">
        {latencyCheck ? '延迟检测仅测连通速度；全量检测出口 IP、地区与风险' : '检测连通性、出口 IP、地区与风险'}
      </span>}
      {!checking && latencyResult && (
        <span className={`proxy-check-message ${latencyUnhealthy ? 'danger' : 'success'}`}
          role={latencyResult.kind === 'error' ? 'alert' : 'status'}>
          <Icon name={latencyUnhealthy ? 'alert' : 'check'} size={13} />
          <span>{latencyText(latencyResult)}</span>
        </span>
      )}
      {!checking && result?.kind === 'health' && (
        <span className={`proxy-check-message ${messageClass}`} role="status">
          <Icon name={unhealthy || risky ? 'alert' : 'check'} size={13} />
          <span>{healthText(result.health)}</span>
        </span>
      )}
      {!checking && result?.kind === 'error' && (
        <span className="proxy-check-message danger" role="alert">
          <Icon name="alert" size={13} />
          <span>检测失败：{result.message}</span>
        </span>
      )}
    </div>
  );
}
