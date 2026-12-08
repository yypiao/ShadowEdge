export interface PersonalSyncSchedulerOptions {
  changeDebounceMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  fullSyncIntervalMs?: number;
}

const DEFAULT_CHANGE_DEBOUNCE_MS = 1_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 5_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 5 * 60_000;
const DEFAULT_FULL_SYNC_INTERVAL_MS = 60 * 60_000;

interface SchedulerTarget {
  hasSession: () => boolean;
  syncNow: (options: { full?: boolean }) => Promise<unknown>;
  onStateChanged?: () => void;
}

/** 把频繁保存合并为增量推送，并在失败退避和每小时全量对账之间共享串行同步队列。 */
export class PersonalSyncScheduler {
  private autoTimer: ReturnType<typeof setTimeout> | undefined;
  private fullTimer: ReturnType<typeof setInterval> | undefined;
  private retryAttempts = 0;
  private stopped = false;
  private readonly options: Required<PersonalSyncSchedulerOptions>;

  constructor(private readonly target: SchedulerTarget, options: PersonalSyncSchedulerOptions = {}) {
    this.options = {
      changeDebounceMs: options.changeDebounceMs ?? DEFAULT_CHANGE_DEBOUNCE_MS,
      retryBaseDelayMs: options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      fullSyncIntervalMs: options.fullSyncIntervalMs ?? DEFAULT_FULL_SYNC_INTERVAL_MS,
    };
  }

  start(): void {
    if (this.stopped || this.fullTimer) return;
    this.fullTimer = setInterval(() => { void this.run(true); }, this.options.fullSyncIntervalMs);
    this.fullTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    if (this.fullTimer) clearInterval(this.fullTimer);
    this.autoTimer = undefined;
    this.fullTimer = undefined;
  }

  notifyLocalChange(): void {
    if (this.stopped || !this.target.hasSession()) return;
    this.schedule(this.options.changeDebounceMs, false);
  }

  scheduleLoginRetry(): void {
    this.schedule(this.options.retryBaseDelayMs, true);
  }

  resetRetries(): void {
    this.retryAttempts = 0;
  }

  sessionEnded(): void {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
    this.retryAttempts = 0;
  }

  private schedule(delayMs: number, full: boolean): void {
    if (this.stopped || !this.target.hasSession()) return;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = setTimeout(() => {
      this.autoTimer = undefined;
      void this.run(full);
    }, delayMs);
    this.autoTimer.unref();
  }

  private async run(full: boolean): Promise<void> {
    if (this.stopped || !this.target.hasSession()) return;
    try {
      await this.target.syncNow({ full });
      this.retryAttempts = 0;
    } catch {
      this.retryAttempts += 1;
      const delay = Math.min(
        this.options.retryMaxDelayMs,
        this.options.retryBaseDelayMs * 2 ** Math.max(0, this.retryAttempts - 1),
      );
      this.schedule(delay, full);
      this.target.onStateChanged?.();
    }
  }
}
