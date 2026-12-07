import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpaRun } from '@shadowedge/core';
import {
  MAX_SESSION_NOTIFICATIONS,
  useStore,
} from '../src/renderer/store.js';

function rpaRun(id: string, status: RpaRun['status']): RpaRun {
  return { id, workflowId: 'workflow-1', profileId: 'profile-1', status, artifacts: [] };
}

describe('本次会话消息中心', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:00:00.000Z'));
    useStore.setState({
      toasts: [], notifications: [], rpaRuns: [], sidebar: 'profiles', proxyFocus: null,
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('提示进入消息中心，toast 自动消失后仍保留记录', () => {
    useStore.getState().toast('info', '环境已创建');

    expect(useStore.getState().toasts).toHaveLength(1);
    expect(useStore.getState().notifications).toEqual([
      expect.objectContaining({
        level: 'info',
        message: '环境已创建',
        createdAt: '2026-12-07T08:00:00.000Z',
        read: false,
      }),
    ]);

    vi.advanceTimersByTime(5000);
    expect(useStore.getState().toasts).toHaveLength(0);
    expect(useStore.getState().notifications).toHaveLength(1);
  });

  it('最新消息在前，并且只保留最近 50 条', () => {
    for (let index = 0; index < MAX_SESSION_NOTIFICATIONS + 5; index += 1) {
      useStore.getState().toast(index % 2 === 0 ? 'info' : 'error', `消息 ${index}`);
    }

    const notifications = useStore.getState().notifications;
    expect(notifications).toHaveLength(MAX_SESSION_NOTIFICATIONS);
    expect(notifications[0]?.message).toBe(`消息 ${MAX_SESSION_NOTIFICATIONS + 4}`);
    expect(notifications.at(-1)?.message).toBe('消息 5');
    expect(new Set(notifications.map((item) => item.id)).size).toBe(MAX_SESSION_NOTIFICATIONS);
  });

  it('全部已读只更新消息记录，重复调用保持幂等', () => {
    useStore.getState().toast('info', '第一条');
    useStore.getState().toast('warn', '第二条');

    useStore.getState().markAllNotificationsRead();
    const read = useStore.getState().notifications;
    expect(read.every((item) => item.read)).toBe(true);

    useStore.getState().markAllNotificationsRead();
    expect(useStore.getState().notifications).toBe(read);
  });

  it('单条消息可独立标为已读，来源默认取当前页面并可显式指定', () => {
    useStore.setState({ sidebar: 'proxies' });
    useStore.getState().toast('warn', '代理不可用');
    useStore.getState().toast('error', '任务失败', { source: 'rpa' });

    const [rpaMessage, proxyMessage] = useStore.getState().notifications;
    expect(proxyMessage).toMatchObject({ source: 'proxies', read: false });
    expect(rpaMessage).toMatchObject({ source: 'rpa', read: false });

    useStore.getState().markNotificationRead(proxyMessage!.id);
    expect(useStore.getState().notifications).toEqual([
      expect.objectContaining({ id: rpaMessage!.id, read: false }),
      expect.objectContaining({ id: proxyMessage!.id, read: true }),
    ]);
  });

  it('代理消息保留线路定位信息，焦点请求可重复并清除', () => {
    useStore.getState().toast('warn', '代理不可用', {
      source: 'proxies', resource: { type: 'proxy', id: 'proxy-1' },
    });

    expect(useStore.getState().notifications[0]?.resource).toEqual({ type: 'proxy', id: 'proxy-1' });
    useStore.getState().requestProxyFocus('proxy-1');
    const first = useStore.getState().proxyFocus;
    expect(first).toMatchObject({ proxyId: 'proxy-1' });

    useStore.getState().requestProxyFocus('proxy-1');
    const second = useStore.getState().proxyFocus;
    expect(second?.seq).toBeGreaterThan(first?.seq ?? 0);

    useStore.getState().clearProxyFocus();
    expect(useStore.getState().proxyFocus).toBeNull();
  });

  it('清空消息中心不影响当前 toast，后续新消息仍可继续记录', () => {
    useStore.getState().toast('error', '暂时失败');
    useStore.getState().clearNotifications();

    expect(useStore.getState().notifications).toEqual([]);
    expect(useStore.getState().toasts).toHaveLength(1);

    useStore.getState().toast('info', '重试成功');
    expect(useStore.getState().notifications).toHaveLength(1);
    expect(useStore.getState().notifications[0]).toMatchObject({
      message: '重试成功',
      read: false,
    });
  });

  it('只在活动 RPA 任务转为失败时提醒，历史失败和重复状态不提醒', () => {
    useStore.getState().setRpaRuns([rpaRun('historical', 'failed')]);
    expect(useStore.getState().notifications).toHaveLength(0);

    useStore.getState().setRpaRuns([rpaRun('run-1', 'running'), rpaRun('run-2', 'queued')]);
    expect(useStore.getState().notifications).toHaveLength(0);

    useStore.getState().setRpaRuns([rpaRun('run-1', 'failed'), rpaRun('run-2', 'failed')]);
    expect(useStore.getState().notifications).toHaveLength(1);
    expect(useStore.getState().notifications[0]).toMatchObject({
      level: 'error',
      source: 'rpa',
      message: '2 个 RPA 任务运行失败，可前往自动化页查看原因',
    });

    useStore.getState().setRpaRuns([rpaRun('run-1', 'failed'), rpaRun('run-2', 'failed')]);
    expect(useStore.getState().notifications).toHaveLength(1);
  });

  it('合并新提交的 RPA 任务时按 ID 更新，不重复保留运行记录', () => {
    useStore.getState().setRpaRuns([rpaRun('run-1', 'running'), rpaRun('run-2', 'succeeded')]);
    useStore.getState().mergeRpaRuns([rpaRun('run-1', 'queued'), rpaRun('run-3', 'queued')]);

    expect(useStore.getState().rpaRuns.map((run) => [run.id, run.status])).toEqual([
      ['run-1', 'queued'],
      ['run-3', 'queued'],
      ['run-2', 'succeeded'],
    ]);
  });
});
