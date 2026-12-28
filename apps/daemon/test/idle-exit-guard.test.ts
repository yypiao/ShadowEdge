import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdleExitGuard, resolveDaemonIdleExitMs } from '../src/idle-exit-guard.js';

describe('IdleExitGuard（B-2 温和退出策略）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('无活跃店铺时，最后一个主控连接断开并在宽限期后自动退出', () => {
    vi.useFakeTimers();
    let clients = 1;
    const onIdleExit = vi.fn();

    const guard = new IdleExitGuard({
      idleExitMs: 5_000,
      getClientCount: () => clients,
      getActiveProfileCount: () => 0,
      onIdleExit,
    });

    guard.notifyClientCount(1);
    clients = 0;
    guard.notifyClientCount(0);

    vi.advanceTimersByTime(4_999);
    expect(onIdleExit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onIdleExit).toHaveBeenCalledTimes(1);
  });

  it('宽限期内若主控重新连入（如页面刷新/SW 重连），取消退出', () => {
    vi.useFakeTimers();
    let clients = 1;
    const onIdleExit = vi.fn();

    const guard = new IdleExitGuard({
      idleExitMs: 5_000,
      getClientCount: () => clients,
      getActiveProfileCount: () => 0,
      onIdleExit,
    });

    guard.notifyClientCount(1);
    clients = 0;
    guard.notifyClientCount(0);

    vi.advanceTimersByTime(3_000);
    clients = 1;
    guard.notifyClientCount(1);

    vi.advanceTimersByTime(10_000);
    expect(onIdleExit).not.toHaveBeenCalled();
  });

  it('仍有活跃店铺时，主控退出不杀店铺，待最后一个店铺关闭后再自动退出', () => {
    vi.useFakeTimers();
    let clients = 1;
    let activeProfiles = 2;
    const onIdleExit = vi.fn();

    const guard = new IdleExitGuard({
      idleExitMs: 5_000,
      pollIntervalMs: 2_000,
      getClientCount: () => clients,
      getActiveProfileCount: () => activeProfiles,
      onIdleExit,
    });

    guard.notifyClientCount(1);
    clients = 0;
    guard.notifyClientCount(0);

    // 即使过了很久，只要还有店铺运行，Daemon 必须保持常驻
    vi.advanceTimersByTime(60_000);
    expect(onIdleExit).not.toHaveBeenCalled();

    // 关掉第一家店铺，仍有 1 家运行，继续保持
    activeProfiles = 1;
    guard.notifyActivityChanged();
    vi.advanceTimersByTime(10_000);
    expect(onIdleExit).not.toHaveBeenCalled();

    // 关掉最后一家店铺，宽限期后自动退出
    activeProfiles = 0;
    guard.notifyActivityChanged();
    vi.advanceTimersByTime(4_999);
    expect(onIdleExit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onIdleExit).toHaveBeenCalledTimes(1);
  });

  it('未接入过真实客户端前不会误触发退出，且支持环境变量禁用', () => {
    vi.useFakeTimers();
    const onIdleExit = vi.fn();

    const guard = new IdleExitGuard({
      idleExitMs: 5_000,
      getClientCount: () => 0,
      getActiveProfileCount: () => 0,
      onIdleExit,
    });

    guard.notifyClientCount(0);
    guard.notifyActivityChanged();
    vi.advanceTimersByTime(30_000);
    expect(onIdleExit).not.toHaveBeenCalled();

    expect(resolveDaemonIdleExitMs({})).toBe(5_000);
    expect(resolveDaemonIdleExitMs({ JUEJIE_DAEMON_IDLE_EXIT_MS: '0' })).toBe(0);
    expect(resolveDaemonIdleExitMs({ JUEJIE_DAEMON_IDLE_EXIT_MS: '12000' })).toBe(12_000);
  });
});
