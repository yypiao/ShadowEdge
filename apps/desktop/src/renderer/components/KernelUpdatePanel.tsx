import { useCallback, useEffect, useRef, useState } from 'react';
import type { KernelReleaseChannel, KernelUpdateState } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError } from '../store.js';

const initialState: KernelUpdateState = {
  phase: 'idle', channel: 'stable', downloadedBytes: 0, canCancel: false, canRetry: false,
};

type Operation = 'check' | 'download' | 'install';

export function KernelUpdatePanel({ onInstalled }: { onInstalled: () => Promise<void> }) {
  const [state, setState] = useState<KernelUpdateState>(initialState);
  const [channel, setChannel] = useState<KernelReleaseChannel>('stable');
  const operation = useRef<Operation>('check');
  const downloadSequence = useRef(0);

  useEffect(() => {
    let disposed = false;
    void window.shadowedge.api['kernelUpdate:getState'](undefined).then((current) => {
      if (!disposed) {
        setState(current);
        setChannel(current.channel);
      }
    }).catch((error: unknown) => toastError(error));
    const unsubscribe = window.shadowedge.on['kernelUpdate:stateChanged']((next) => {
      setState(next);
      setChannel(next.channel);
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const check = useCallback(async (selected: KernelReleaseChannel = channel) => {
    operation.current = 'check';
    try {
      const next = await window.shadowedge.api['kernelUpdate:check']({ channel: selected });
      setState(next);
      setChannel(selected);
    } catch (error) { toastError(error); }
  }, [channel]);

  const download = async () => {
    if (!state.release) return;
    operation.current = 'download';
    const sequence = ++downloadSequence.current;
    try {
      const next = await window.shadowedge.api['kernelUpdate:download']({
        releaseVersion: state.release.releaseVersion,
      });
      // 取消后立即续传时，上一次下载的 IPC 响应可能晚于新操作，不能覆盖新状态。
      if (sequence === downloadSequence.current) setState(next);
    } catch (error) { toastError(error); }
  };

  const install = async () => {
    operation.current = 'install';
    try {
      const next = await window.shadowedge.api['kernelUpdate:installPending'](undefined);
      setState(next);
      if (next.phase === 'installed') {
        await onInstalled();
      }
    } catch (error) { toastError(error); }
  };

  const retry = async () => {
    const action = state.retryAction ?? operation.current;
    if (action === 'install') await install();
    else if (action === 'download') await download();
    else await check();
  };

  const cancel = async () => {
    try { setState(await window.shadowedge.api['kernelUpdate:cancel'](undefined)); }
    catch (error) { toastError(error); }
  };

  const busy = state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'installing';
  const percent = state.totalBytes && state.totalBytes > 0
    ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
    : 0;
  const release = state.release;
  const statusText = phaseText(state);

  return (
    <div className="kernel-update-panel">
      <div className="kernel-update-heading">
        <div>
          <strong>在线更新</strong>
          <span role="status">{statusText}</span>
        </div>
        <button type="button" className="button small" disabled={busy} onClick={() => void check()}>
          <Icon name="download" size={14} />{state.phase === 'checking' ? '检查中…' : '检查内核更新'}
        </button>
      </div>

      {release && (state.phase === 'available' || state.phase === 'downloading' || state.phase === 'ready' || state.phase === 'installing' || state.phase === 'error') && (
        <div className="kernel-release-card">
          <div className="kernel-release-title">
            <strong>{release.releaseVersion}</strong>
            {release.severity !== 'optional' && (
              <span className={`status-pill ${release.severity === 'critical' ? 'danger' : 'warning'}`}>
                {release.severity === 'critical' ? '重要安全更新' : '推荐更新'}
              </span>
            )}
          </div>
          {release.releaseNotes && <p className="kernel-release-notes">{release.releaseNotes}</p>}
          {release.minAppVersion && <p className="form-hint">需要桌面应用版本 {release.minAppVersion} 或更高。</p>}
        </div>
      )}

      {state.phase === 'available' && (
        <div className="kernel-update-actions">
          <button type="button" className="button primary small" onClick={() => void download()}>
            下载内核{release ? `（${formatBytes(release.artifact.sizeBytes)}）` : ''}
          </button>
          <span className="form-hint">下载完成后仍需手动安装，已有环境不会自动切换。</span>
        </div>
      )}

      {state.phase === 'downloading' && (
        <div className="kernel-download-progress">
          <progress max={100} value={percent} aria-label="内核下载进度" />
          <span>{`${formatBytes(state.downloadedBytes)} / ${formatBytes(state.totalBytes ?? 0)} · ${percent}%`}</span>
          <button type="button" className="button small" disabled={!state.canCancel} onClick={() => void cancel()}>
            {state.canCancel ? '取消下载' : '正在取消…'}
          </button>
        </div>
      )}

      {state.phase === 'cancelled' && (
        <div className="kernel-update-actions">
          <button type="button" className="button small" onClick={() => void retry()}>继续下载</button>
          <span className="form-hint">已下载的部分会保留，并在服务器支持时从断点继续。</span>
        </div>
      )}

      {state.phase === 'ready' && (
        <div className="kernel-update-actions">
          <button type="button" className="button primary small" onClick={() => void install()}>安装已下载内核</button>
          <span className="form-hint">验签和安装前请先停止全部环境；安装只改变新环境的默认版本。</span>
        </div>
      )}

      {state.phase === 'installing' && <p className="form-hint" role="status">正在校验签名与文件完整性，请勿关闭应用…</p>}
      {state.phase === 'installed' && (
        <div className="inline-notice success" role="status"><Icon name="check" size={14} /><span>内核 {state.installedVersion} 已安装并激活，已有固定版本环境保持不变。</span></div>
      )}

      {state.phase === 'error' && state.error && (
        <div className="inline-notice warning kernel-update-error" role="alert">
          <Icon name="alert" size={14} />
          <span>{state.error.message}</span>
          {state.canRetry && (
            <button type="button" className="button small" onClick={() => void retry()}>
              {state.retryAction === 'install' ? '重新安装' : state.retryAction === 'download' ? '重新下载' : '重新检查'}
            </button>
          )}
        </div>
      )}

      <details className="kernel-channel-details">
        <summary>开发与内测渠道</summary>
        <div className="kernel-channel-body">
          <label htmlFor="kernel-update-channel">更新渠道</label>
          <select
            id="kernel-update-channel"
            value={channel}
            disabled={busy}
            onChange={(event) => setChannel(event.target.value as KernelReleaseChannel)}
          >
            <option value="stable">稳定版（市场用户）</option>
            <option value="beta">Beta（内测白名单）</option>
            <option value="dev">开发版（开发白名单）</option>
          </select>
          <button type="button" className="button small" disabled={busy} onClick={() => void check(channel)}>
            检查所选渠道
          </button>
          <p className="form-hint">非稳定渠道需要当前账号在发布服务的白名单中；无权限时请联系管理员。</p>
        </div>
      </details>
    </div>
  );
}

function phaseText(state: KernelUpdateState): string {
  switch (state.phase) {
    case 'idle': return '尚未检查';
    case 'checking': return '正在查询可用版本…';
    case 'up-to-date': return state.release ? `当前可用版本 ${state.release.releaseVersion}` : '当前渠道暂无发布版本';
    case 'available': return '发现可用内核更新';
    case 'downloading': return '正在下载，可随时取消并稍后继续';
    case 'ready': return '下载和完整性校验已完成';
    case 'installing': return '正在安装并验签';
    case 'installed': return `已安装 ${state.installedVersion ?? state.release?.releaseVersion ?? ''}`;
    case 'cancelled': return '下载已取消，可重试继续';
    case 'error': return '更新未完成，请查看原因';
    default: return '';
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
