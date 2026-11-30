import type { ProfileProxyStatus, ProxyHealth, Uuid } from '@shadowedge/core';

interface RecoveryDeps {
  checkPrimary: (profileId: Uuid, proxyId: Uuid) => Promise<ProxyHealth>;
  emitHealth: (health: ProxyHealth) => void;
  isActive: (profileId: Uuid) => boolean;
}

/** 后台只补充健康事件；临时状态由中继自动恢复，固定资源分流不做无意义探测。 */
export class ProxyRecoveryMonitor {
  private readonly statuses = new Map<Uuid, ProfileProxyStatus>();
  private readonly timers = new Map<Uuid, NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly deps: RecoveryDeps,
    private readonly intervalMs = 60_000,
  ) {}

  update(status: ProfileProxyStatus): void {
    if (this.closed) return;
    this.statuses.set(status.profileId, status);
    this.clearTimer(status.profileId);
    const hasTemporaryRoute = status.routes.length === 0 ||
      status.routes.some((route) => route.kind === 'temporary-host' || route.kind === 'temporary-profile');
    if (status.active !== 'primary' && hasTemporaryRoute && status.primaryProxyId && this.deps.isActive(status.profileId)) {
      this.schedule(status.profileId, status.primaryProxyId);
    }
  }

  stopProfile(profileId: Uuid): void {
    this.statuses.delete(profileId);
    this.clearTimer(profileId);
  }

  close(): void {
    this.closed = true;
    this.statuses.clear();
    for (const profileId of this.timers.keys()) this.clearTimer(profileId);
  }

  private schedule(profileId: Uuid, primaryProxyId: Uuid): void {
    const timer = setTimeout(() => {
      this.timers.delete(profileId);
      void this.probe(profileId, primaryProxyId);
    }, this.intervalMs);
    timer.unref();
    this.timers.set(profileId, timer);
  }

  private async probe(profileId: Uuid, primaryProxyId: Uuid): Promise<void> {
    const status = this.statuses.get(profileId);
    const hasTemporaryRoute = status?.routes.length === 0 ||
      status?.routes.some((route) => route.kind === 'temporary-host' || route.kind === 'temporary-profile');
    if (this.closed || !status || status.active === 'primary' || !hasTemporaryRoute || !this.deps.isActive(profileId)) {
      this.stopProfile(profileId);
      return;
    }
    let health: ProxyHealth;
    try {
      health = await this.deps.checkPrimary(profileId, primaryProxyId);
    } catch (error) {
      health = {
        proxyId: primaryProxyId,
        checkedAt: new Date().toISOString(),
        reachable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // 只发健康事件；禁止在这里重启、切回或重放任何页面请求。
    if (!this.closed && this.statuses.has(profileId)) this.deps.emitHealth(health);
    const current = this.statuses.get(profileId);
    if (!this.closed && current?.active !== 'primary' && this.deps.isActive(profileId)) {
      this.schedule(profileId, primaryProxyId);
    }
  }

  private clearTimer(profileId: Uuid): void {
    const timer = this.timers.get(profileId);
    if (timer) clearTimeout(timer);
    this.timers.delete(profileId);
  }
}
