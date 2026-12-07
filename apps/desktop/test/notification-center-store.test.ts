import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SESSION_NOTIFICATIONS,
  useStore,
} from '../src/renderer/store.js';

describe('本次会话消息中心', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:00:00.000Z'));
    useStore.setState({ toasts: [], notifications: [] });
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
});
