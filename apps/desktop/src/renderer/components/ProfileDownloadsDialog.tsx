import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserProfile, ProfileDownloadItem, ProfileDownloadState } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { useDialogFocus } from './useDialogFocus.js';
import { errorMessage, toastError, useStore } from '../store.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
}

const STATE_LABELS: Record<ProfileDownloadState, string> = {
  in_progress: '下载中',
  complete: '已完成',
  cancelled: '已取消',
  interrupted: '已中断',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / (1024 ** index);
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function formatStartedAt(value?: string): string {
  if (!value) return '开始时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '开始时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function ProfileDownloadsDialog({ profile, onClose }: Props) {
  const status = useStore((state) =>
    state.profiles.find((candidate) => candidate.id === profile.id)?.status ?? profile.status);
  const running = status === 'running';
  const [downloads, setDownloads] = useState<ProfileDownloadItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const actionPendingRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  const load = useCallback(async (initial: boolean, silent = false) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setReading(true);
    if (initial) setLoading(true);
    else if (!silent) setRefreshing(true);
    setError('');
    try {
      const items = await window.shadowedge.api['profile:listDownloads']({ profileId: profile.id });
      setDownloads(items);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      loadingRef.current = false;
      setReading(false);
      setLoading(false);
      setRefreshing(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void load(true);
  }, [load]);

  useEffect(() => {
    // Chromium 的 History 提交可能延迟数秒；运行期间静默轮询，避免用户反复点击刷新。
    if (!running || error) return;
    const timer = window.setInterval(() => {
      if (!loadingRef.current && !actionPendingRef.current) void load(false, true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [running, error, load]);

  const runAction = async (
    key: string,
    operation: () => Promise<void>,
    successMessage: string,
  ) => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    setPendingAction(key);
    try {
      await operation();
      useStore.getState().toast('info', successMessage);
    } catch (actionError) {
      toastError(actionError);
    } finally {
      actionPendingRef.current = false;
      setPendingAction(null);
    }
  };

  const actionDisabled = pendingAction !== null;

  return (
    <div
      className="dialog-backdrop downloads-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && pendingAction === null) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog-panel downloads-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-downloads-title"
        aria-describedby="profile-downloads-description"
        aria-busy={loading || refreshing}
      >
        <div className="downloads-heading">
          <div className="downloads-heading-icon"><Icon name="download" size={20} /></div>
          <div>
            <h3 id="profile-downloads-title">下载记录</h3>
            <p id="profile-downloads-description">{profile.name} · 定位文件或打开浏览器下载页</p>
          </div>
          <button
            type="button"
            className="icon-button downloads-close"
            aria-label="关闭下载记录"
            data-dialog-initial-focus
            onClick={onClose}
          >×</button>
        </div>

        <div className="downloads-toolbar">
          <span className="downloads-location">
            <Icon name="folder" size={13} />
            新下载保留原文件名，统一保存到系统“下载”文件夹的 JueJie 目录。
          </span>
          <div className="downloads-toolbar-actions">
            <button
              type="button"
              className="button small"
              disabled={actionDisabled || reading}
              onClick={() => void load(false)}
            >
              <Icon name="refresh" size={12} className={refreshing ? 'spin-icon' : undefined} />
              {refreshing ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="button small"
              disabled={actionDisabled}
              onClick={() => void runAction(
                'folder',
                () => window.shadowedge.api['profile:openDownloadsFolder']({ profileId: profile.id }),
                '已打开下载目录',
              )}
            >
              <Icon name="folder" size={12} />
              {pendingAction === 'folder' ? '打开中…' : '下载目录'}
            </button>
            <button
              type="button"
              className="button small primary"
              disabled={actionDisabled || !running}
              title={running ? '打开 chrome://downloads' : '启动环境后可打开浏览器下载页'}
              onClick={() => void runAction(
                'page',
                () => window.shadowedge.api['profile:openDownloadsPage']({ profileId: profile.id }),
                '已打开浏览器下载页',
              )}
            >
              <Icon name="download" size={12} />
              {pendingAction === 'page' ? '打开中…' : running ? '浏览器下载页' : '环境未运行'}
            </button>
          </div>
        </div>

        <div className="downloads-content">
          {loading ? (
            <div className="downloads-state" role="status">
              <span className="loading-spinner" />
              <strong>正在读取下载记录…</strong>
            </div>
          ) : error ? (
            <div className="downloads-state error" role="alert">
              <Icon name="alert" size={23} />
              <strong>下载记录暂时无法读取</strong>
              <span>{error}</span>
              <button type="button" className="button" disabled={refreshing} onClick={() => void load(true)}>
                重新加载
              </button>
            </div>
          ) : downloads.length === 0 ? (
            <div className="downloads-state empty">
              <Icon name="download" size={25} />
              <strong>还没有下载记录</strong>
              <span>在该环境中下载文件后，可回到这里刷新并定位文件。</span>
            </div>
          ) : (
            <div className="download-list" aria-label="下载文件列表">
              {downloads.map((item) => {
                const revealKey = `reveal:${item.id}`;
                const missing = !item.fileExists;
                return (
                  <article className="download-item" key={item.id} data-download-id={item.id}>
                    <div className="download-file-icon"><Icon name="download" size={16} /></div>
                    <div className="download-file-body">
                      <div className="download-file-title">
                        <strong title={item.fileName}>{item.fileName}</strong>
                        <span className={`download-state ${item.state}`}>
                          {STATE_LABELS[item.state]}
                        </span>
                        {item.temporary && <span className="download-temporary">旧版临时文件</span>}
                      </div>
                      <div className="download-file-meta">
                        <span>{formatStartedAt(item.startedAt)}</span>
                        <span>
                          {formatBytes(item.receivedBytes)}
                          {item.totalBytes ? ` / ${formatBytes(item.totalBytes)}` : ''}
                        </span>
                        {missing && <span className="download-missing">原文件已移动或清理</span>}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="button small download-reveal"
                      disabled={actionDisabled || missing}
                      title={missing ? '原文件已移动或删除，可打开下载目录重新查找' : '在文件管理器中选中此文件'}
                      onClick={() => void runAction(
                        revealKey,
                        () => window.shadowedge.api['profile:showDownloadInFolder']({
                          profileId: profile.id,
                          downloadId: item.id,
                        }),
                        `已请求在文件夹中显示 ${item.fileName}`,
                      )}
                    >
                      <Icon name="folder" size={12} />
                      {pendingAction === revealKey ? '定位中…' : missing ? '文件不存在' : '在文件夹中显示'}
                    </button>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        <div className="downloads-footer">
          <span>若文件已被移动或清理，可打开下载目录重新查找。</span>
          <button type="button" className="button" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
