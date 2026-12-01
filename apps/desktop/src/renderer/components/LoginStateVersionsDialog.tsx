import { useCallback, useEffect, useState } from 'react';
import type { BrowserProfile, ProfileStateSummary, ProfileStateVersion, ProfileStateVersionList } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError, useStore } from '../store.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
}

const REASON_LABELS = {
  manual: '手动保存',
  close: '正常停止',
  'before-restore': '恢复前保护',
} as const;

export function LoginStateVersionsDialog({ profile, onClose }: Props) {
  const [data, setData] = useState<ProfileStateVersionList>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<ProfileStateVersion>();
  const running = profile.status === 'running';
  const launching = profile.status === 'launching';

  const refresh = useCallback(async () => {
    try {
      setData(await window.shadowedge.api['profileState:listVersions'](profile.id));
    } catch (error) {
      toastError(error);
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => { void refresh(); }, [refresh]);

  const checkpoint = async () => {
    setBusy(true);
    try {
      const version = await window.shadowedge.api['profileState:checkpoint'](profile.id);
      useStore.getState().toast('info', `已保存登录态版本：${version.cookieCount} 个 Cookie，${version.originCount} 个站点`);
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const result = await window.shadowedge.api['profileState:restore']({
        profileId: profile.id,
        versionId: selected.id,
        confirmed: true,
      });
      useStore.getState().toast('info', result.safetyVersion
        ? '登录态已恢复，原状态已保存为“恢复前保护”版本'
        : '登录态已恢复，下次启动环境时生效');
      setSelected(undefined);
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop state-versions-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <section className="dialog-panel state-versions-dialog" role="dialog" aria-modal="true" aria-label={`登录态版本 ${profile.name}`} onClick={(event) => event.stopPropagation()}>
        <div className="state-versions-heading">
          <div className="state-versions-heading-icon"><Icon name="shield" size={21} /></div>
          <div><h3>登录态版本</h3><p>{profile.name} · 误清或恢复错误时，可回到之前的浏览器状态。</p></div>
          <button type="button" className="icon-button" aria-label="关闭登录态版本" disabled={busy} onClick={onClose}>×</button>
        </div>
        <div className="inline-notice"><Icon name="shield" size={14} /><span>仅在本机加密保存，不会上传。页面只显示数量，不提供 Cookie 明文查看；每个环境最多保留 8 个版本或 384MB。</span></div>

        <div className="state-current-card">
          <div className="state-current-title"><div><span className="state-current-dot" /><strong>当前登录态</strong></div>{data?.current && <span>更新于 {formatDate(data.current.updatedAt)}</span>}</div>
          {data?.current ? <StateSummary summary={data.current} /> : <div className="state-current-empty">还没有完整快照。启动环境并正常停止一次后会自动生成。</div>}
          <button type="button" className="button state-checkpoint-button" disabled={busy || launching || (!running && !data?.current)} onClick={() => void checkpoint()}>
            <Icon name="plus" size={13} />{busy ? '处理中…' : running ? '保存运行中的当前版本' : '保存当前版本'}
          </button>
        </div>

        <div className="state-version-list-heading"><strong>历史版本</strong><span>{data?.versions.length ?? 0} 个</span></div>
        <div className="state-version-list">
          {loading ? <div className="state-versions-empty">正在读取加密版本…</div> : data?.versions.length ? data.versions.map((version) => (
            <article className={`state-version-item${selected?.id === version.id ? ' selected' : ''}`} key={version.id}>
              <div className="state-version-marker"><Icon name={version.reason === 'before-restore' ? 'shield' : version.reason === 'close' ? 'check' : 'plus'} size={14} /></div>
              <div className="state-version-body">
                <div className="state-version-title"><strong>{formatDate(version.createdAt)}</strong><span className={`state-reason ${version.reason}`}>{REASON_LABELS[version.reason]}</span></div>
                <StateSummary summary={version} />
                <div className="state-version-size">加密大小 {formatBytes(version.storageBytes)}</div>
              </div>
              <button type="button" className="button small" disabled={busy || running || launching} title={running || launching ? '请先停止环境' : '恢复此版本'} onClick={() => setSelected(version)}>恢复</button>
            </article>
          )) : <div className="state-versions-empty"><Icon name="scroll" size={22} /><strong>还没有历史版本</strong><span>正常停止环境会自动留存，也可以手动保存检查点。</span></div>}
        </div>

        {running && <div className="inline-notice warning state-running-notice"><Icon name="alert" size={14} /><span>环境正在运行，可以保存当前版本；恢复历史版本前请先停止环境。</span></div>}
        {selected && (
          <div className="state-restore-confirmation" aria-label="确认恢复登录态版本">
            <div><strong>恢复到 {formatDate(selected.createdAt)}？</strong><p>当前登录态会先自动保存为“恢复前保护”，再从下次启动开始使用所选版本。</p></div>
            <div><button type="button" disabled={busy} onClick={() => setSelected(undefined)}>取消</button><button type="button" className="primary" disabled={busy} onClick={() => void restore()}>确认恢复</button></div>
          </div>
        )}
        <div className="dialog-actions"><button type="button" disabled={busy} onClick={onClose}>关闭</button></div>
      </section>
    </div>
  );
}

function StateSummary({ summary }: { summary: ProfileStateSummary }) {
  return (
    <div className="state-summary" aria-label="登录态内容数量">
      <span><strong>{summary.cookieCount}</strong> Cookie</span>
      <span><strong>{summary.originCount}</strong> 站点</span>
      <span><strong>{summary.indexedDbCount}</strong> IndexedDB</span>
      <span><strong>{summary.opfsFileCount}</strong> OPFS 文件</span>
      <span><strong>{summary.openTabCount}</strong> 页面</span>
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(value));
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
