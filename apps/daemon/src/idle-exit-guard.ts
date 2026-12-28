import type { Logger } from '@shadowedge/core';

export interface IdleExitGuardOptions {
  /** 所有主控连接断开且无活跃店铺后，等待自动退出的宽限时间（毫秒）；<= 0 表示禁用自动退出。 */
  idleExitMs: number;
  /** 无活跃主控连接但仍有店铺运行时，兜底轮询活跃店铺数的间隔（毫秒）。 */
  pollIntervalMs?: number;
  getClientCount: () => number;
  getActiveProfileCount: () => number;
  onIdleExit: () => void;
  logger?: Logger;
}

/**
 * 温和退出守卫（B-2 策略）：
 * - 至少接入过一次真实主控客户端后生效；
 * - 主控浏览器退出（连接数归 0）时：
 *   - 若无运行中店铺，等待 idleExitMs（避开页面刷新/SW 重连窗口）后自动优雅退出；
 *   - 若仍有运行中店铺，保持 Daemon 常驻不打断店铺，待最后一个店铺关闭后再自动退出；
 * - 宽限期内若有新主控重新连入或拉起新店铺，立即取消退出定时器。
 */
export class IdleExitGuard {
  private hadClient = false;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly options: IdleExitGuardOptions) {}

  notifyClientCount(count: number): void {
    if (this.stopped || this.options.idleExitMs <= 0) return;
    if (count > 0) {
      this.hadClient = true;
      this.clearTimers();
      return;
    }
    this.evaluate();
  }

  notifyActivityChanged(): void {
    if (this.stopped || this.options.idleExitMs <= 0) return;
    this.evaluate();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.exitTimer) {
      clearTimeout(this.exitTimer);
      this.exitTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private evaluate(): void {
    if (this.stopped || !this.hadClient) return;

    const clients = this.options.getClientCount();
    if (clients > 0) {
      this.clearTimers();
      return;
    }

    const activeProfiles = this.options.getActiveProfileCount();
    if (activeProfiles > 0) {
      if (this.exitTimer) {
        clearTimeout(this.exitTimer);
        this.exitTimer = undefined;
      }
      // 主控已退出但仍有店铺运行：启动兜底轮询，防止某些异常退出未触发事件导致残留。
      if (!this.pollTimer) {
        const intervalMs = Math.max(200, this.options.pollIntervalMs ?? 5_000);
        this.pollTimer = setInterval(() => this.evaluate(), intervalMs);
        this.pollTimer.unref?.();
      }
      return;
    }

    // clients === 0 && activeProfiles === 0
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.exitTimer) return;

    this.options.logger?.info('主控连接与活跃店铺均已归零，将在宽限期后自动退出 Daemon', {
      idleExitMs: this.options.idleExitMs,
    });
    this.exitTimer = setTimeout(() => {
      this.exitTimer = undefined;
      if (this.stopped) return;
      if (this.options.getClientCount() > 0 || this.options.getActiveProfileCount() > 0) {
        this.evaluate();
        return;
      }
      this.stopped = true;
      this.options.onIdleExit();
    }, this.options.idleExitMs);
    this.exitTimer.unref?.();
  }
}

export function resolveDaemonIdleExitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JUEJIE_DAEMON_IDLE_EXIT_MS?.trim();
  if (!raw) return 5_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 5_000;
  return parsed <= 0 ? 0 : Math.floor(parsed);
}
