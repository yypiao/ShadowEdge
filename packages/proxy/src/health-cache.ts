import type { ProxyHealth, Uuid } from '@shadowedge/core';

interface CacheEntry {
  health: ProxyHealth;
  cachedAt: number;
  expiresAt: number;
}

/** 按代理 + 环境前置隔离 TTL 与在途请求；同一出口的不同链路不得共用检测结果。 */
export class ProxyHealthCache {
  private readonly entries = new Map<Uuid, CacheEntry>();
  private readonly pending = new Map<Uuid, Promise<ProxyHealth>>();

  constructor(
    private readonly ttlMs = 5 * 60 * 1000,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('健康缓存 TTL 必须为正数');
  }

  invalidate(proxyId: Uuid): void {
    for (const key of this.entries.keys()) {
      if (key === proxyId || key.startsWith(`${proxyId}\0`)) this.entries.delete(key);
    }
  }

  async get(
    proxyId: Uuid,
    loader: () => Promise<ProxyHealth>,
    forceRefresh = false,
    upstreamId?: Uuid,
  ): Promise<ProxyHealth> {
    const key = upstreamId ? `${proxyId}\0${upstreamId}` : proxyId;
    const at = this.now();
    const cached = this.entries.get(key);
    if (!forceRefresh && cached && at < cached.expiresAt) {
      return this.decorate(cached, true);
    }
    const existing = this.pending.get(key);
    if (existing) return existing;
    const request = (async () => {
      const health = await loader();
      const cachedAt = this.now();
      const entry = {
        health: { ...health, cache: undefined },
        cachedAt,
        expiresAt: cachedAt + this.ttlMs,
      };
      this.entries.set(key, entry);
      return this.decorate(entry, false);
    })();
    this.pending.set(key, request);
    try {
      return await request;
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  private decorate(entry: CacheEntry, hit: boolean): ProxyHealth {
    return {
      ...entry.health,
      cache: {
        hit,
        cachedAt: new Date(entry.cachedAt).toISOString(),
        expiresAt: new Date(entry.expiresAt).toISOString(),
      },
    };
  }
}
