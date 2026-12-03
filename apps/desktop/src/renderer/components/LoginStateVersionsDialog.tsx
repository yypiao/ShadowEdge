import { useCallback, useEffect, useState } from 'react';
import type {
  AuthSessionInfo,
  BrowserProfile,
  ProfileStateSummary,
  ProfileStateSyncDescriptor,
  ProfileStateVersion,
  ProfileStateVersionList,
} from '@shadowedge/core';
import { Icon } from './Icon.js';
import { errorMessage, toastError, useStore } from '../store.js';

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
  const [view, setView] = useState<'local' | 'cloud'>('local');
  const [data, setData] = useState<ProfileStateVersionList>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<ProfileStateVersion>();
  const [session, setSession] = useState<AuthSessionInfo>();
  const [cloudVersions, setCloudVersions] = useState<ProfileStateSyncDescriptor[]>([]);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState('');
  const [selectedCloud, setSelectedCloud] = useState<ProfileStateSyncDescriptor>();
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

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const refreshCloud = useCallback(async () => {
    setCloudLoading(true);
    setCloudError('');
    try {
      const currentSession = await window.shadowedge.api['auth:getSession'](undefined);
      setSession(currentSession);
      if (!currentSession) {
        setCloudVersions([]);
        return;
      }
      setCloudVersions(await window.shadowedge.api['profileState:listCloud'](profile.id));
    } catch (error) {
      setCloudError(errorMessage(error));
    } finally {
      setCloudLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    if (view === 'cloud') void refreshCloud();
  }, [view, refreshCloud]);

  const switchView = (next: 'local' | 'cloud') => {
    if (busy) return;
    setView(next);
    setSelected(undefined);
    setSelectedCloud(undefined);
  };

  const checkpoint = async () => {
    setBusy(true);
    try {
      const version = await window.shadowedge.api['profileState:checkpoint'](profile.id);
      useStore
        .getState()
        .toast(
          'info',
          `已保存登录态版本：${version.cookieCount} 个 Cookie，${version.originCount} 个站点`,
        );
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
      useStore
        .getState()
        .toast(
          'info',
          result.safetyVersion
            ? '登录态已恢复，原状态已保存为“恢复前保护”版本'
            : '登录态已恢复，下次启动环境时生效',
        );
      setSelected(undefined);
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const upload = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await window.shadowedge.api['profileState:upload'](profile.id);
      useStore
        .getState()
        .toast(
          'info',
          result.created
            ? `云端登录态已上传，代际 ${result.descriptor.stateGeneration}`
            : '云端已保存此检查点，无需重复上传',
        );
      await refreshCloud();
    } catch (error) {
      setCloudError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const restoreCloud = async () => {
    if (!selectedCloud || busy) return;
    setBusy(true);
    try {
      const result = await window.shadowedge.api['profileState:restoreCloud']({
        profileId: profile.id,
        deviceId: selectedCloud.deviceId,
        stateGeneration: selectedCloud.stateGeneration,
        confirmed: true,
      });
      useStore
        .getState()
        .toast(
          'info',
          result.safetyVersion
            ? '云端登录态已恢复，原状态已保存为“恢复前保护”版本'
            : '云端登录态已恢复，下次启动环境时生效',
        );
      setSelectedCloud(undefined);
      await Promise.all([refresh(), refreshCloud()]);
    } catch (error) {
      setCloudError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const openAccountSettings = () => {
    useStore.getState().setSidebar('settings');
    onClose();
  };

  return (
    <div
      className="dialog-backdrop state-versions-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <section
        className="dialog-panel state-versions-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`登录态版本 ${profile.name}`}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || busy) return;
          if (selected) setSelected(undefined);
          else if (selectedCloud) setSelectedCloud(undefined);
          else onClose();
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="state-versions-heading">
          <div className="state-versions-heading-icon">
            <Icon name="shield" size={21} />
          </div>
          <div>
            <h3>登录态版本</h3>
            <p>{profile.name} · 误清或恢复错误时，可回到之前的浏览器状态。</p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭登录态版本"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="segmented state-version-tabs" role="tablist" aria-label="登录态存储位置">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'local'}
            className={view === 'local' ? 'active' : ''}
            disabled={busy}
            onClick={() => switchView('local')}
          >
            <Icon name="scroll" size={13} />
            本机版本
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'cloud'}
            className={view === 'cloud' ? 'active' : ''}
            disabled={busy}
            onClick={() => switchView('cloud')}
          >
            <Icon name="upload" size={13} />
            云端同步
          </button>
        </div>
        <div className="inline-notice">
          <Icon name="shield" size={14} />
          <span>
            {view === 'local'
              ? '本机版本仅在这台电脑加密保存，不会自动上传。每个环境最多保留 8 个版本或 384MB。'
              : '只有你点击上传后才会保存到云端；Cookie、站点数据和历史始终加密，页面不提供明文查看。'}
          </span>
        </div>

        {view === 'local' ? (
          <div role="tabpanel" aria-label="本机登录态版本">
            <div className="state-current-card">
              <div className="state-current-title">
                <div>
                  <span className="state-current-dot" />
                  <strong>当前登录态</strong>
                </div>
                {data?.current && <span>更新于 {formatDate(data.current.updatedAt)}</span>}
              </div>
              {data?.current ? (
                <StateSummary summary={data.current} />
              ) : (
                <div className="state-current-empty">
                  还没有完整快照。启动环境并正常停止一次后会自动生成。
                </div>
              )}
              <button
                type="button"
                className="button state-checkpoint-button"
                disabled={busy || launching || (!running && !data?.current)}
                onClick={() => void checkpoint()}
              >
                <Icon name="plus" size={13} />
                {busy ? '处理中…' : running ? '保存运行中的当前版本' : '保存当前版本'}
              </button>
            </div>

            <div className="state-version-list-heading">
              <strong>历史版本</strong>
              <span>{data?.versions.length ?? 0} 个</span>
            </div>
            <div className="state-version-list">
              {loading ? (
                <div className="state-versions-empty">正在读取加密版本…</div>
              ) : data?.versions.length ? (
                data.versions.map((version) => (
                  <article
                    className={`state-version-item${selected?.id === version.id ? ' selected' : ''}`}
                    key={version.id}
                  >
                    <div className="state-version-marker">
                      <Icon
                        name={
                          version.reason === 'before-restore'
                            ? 'shield'
                            : version.reason === 'close'
                              ? 'check'
                              : 'plus'
                        }
                        size={14}
                      />
                    </div>
                    <div className="state-version-body">
                      <div className="state-version-title">
                        <strong>{formatDate(version.createdAt)}</strong>
                        <span className={`state-reason ${version.reason}`}>
                          {REASON_LABELS[version.reason]}
                        </span>
                      </div>
                      <StateSummary summary={version} />
                      <div className="state-version-size">
                        加密大小 {formatBytes(version.storageBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="button small"
                      disabled={busy || running || launching}
                      title={running || launching ? '请先停止环境' : '恢复此版本'}
                      onClick={() => setSelected(version)}
                    >
                      恢复
                    </button>
                  </article>
                ))
              ) : (
                <div className="state-versions-empty">
                  <Icon name="scroll" size={22} />
                  <strong>还没有历史版本</strong>
                  <span>正常停止环境会自动留存，也可以手动保存检查点。</span>
                </div>
              )}
            </div>

            {running && (
              <div className="inline-notice warning state-running-notice">
                <Icon name="alert" size={14} />
                <span>环境正在运行，可以保存当前版本；恢复历史版本前请先停止环境。</span>
              </div>
            )}
            {selected && (
              <div className="state-restore-confirmation" aria-label="确认恢复登录态版本">
                <div>
                  <strong>恢复到 {formatDate(selected.createdAt)}？</strong>
                  <p>当前登录态会先自动保存为“恢复前保护”，再从下次启动开始使用所选版本。</p>
                </div>
                <div>
                  <button type="button" disabled={busy} onClick={() => setSelected(undefined)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void restore()}
                  >
                    确认恢复
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div role="tabpanel" aria-label="云端登录态版本">
            {!session && !cloudLoading && !cloudError ? (
              <div className="state-versions-empty state-cloud-login">
                <Icon name="key" size={23} />
                <strong>登录账号后使用云端同步</strong>
                <span>用于换电脑或重装后按版本恢复；不上传账号密码，也不会自动覆盖本机状态。</span>
                <button type="button" className="button primary" onClick={openAccountSettings}>
                  前往账号与云同步
                </button>
              </div>
            ) : (
              <>
                <div className="state-cloud-toolbar">
                  <div>
                    <strong>当前完整快照</strong>
                    <span>
                      {data?.current
                        ? `本机更新于 ${formatDate(data.current.updatedAt)}`
                        : '本机还没有可上传的完整快照'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy || running || launching || !data?.current || !session}
                    title={
                      running || launching
                        ? '请先停止环境'
                        : !data?.current
                          ? '请先启动并正常停止环境'
                          : '上传当前登录态'
                    }
                    onClick={() => void upload()}
                  >
                    <Icon name="upload" size={13} />
                    {busy ? '处理中…' : '上传当前登录态'}
                  </button>
                </div>
                {(running || launching) && (
                  <div className="inline-notice warning state-running-notice">
                    <Icon name="alert" size={14} />
                    <span>环境正在运行。为避免上传旧快照，请正常停止后再上传或恢复云端版本。</span>
                  </div>
                )}
                <div className="state-version-list-heading">
                  <strong>云端版本</strong>
                  <button
                    type="button"
                    className="button small"
                    disabled={busy || cloudLoading}
                    onClick={() => void refreshCloud()}
                  >
                    {cloudLoading ? '正在刷新…' : '刷新'}
                  </button>
                </div>
                {cloudError && (
                  <div className="inline-notice warning state-cloud-error" role="alert">
                    <Icon name="alert" size={14} />
                    <span>{cloudError}</span>
                    <button
                      type="button"
                      className="button small"
                      disabled={busy || cloudLoading}
                      onClick={() => void refreshCloud()}
                    >
                      重试
                    </button>
                  </div>
                )}
                <div className="state-version-list state-cloud-list">
                  {cloudLoading && cloudVersions.length === 0 ? (
                    <div className="state-versions-empty">正在读取云端加密版本…</div>
                  ) : cloudVersions.length ? (
                    cloudVersions.map((version) => {
                      const selected =
                        selectedCloud?.deviceId === version.deviceId &&
                        selectedCloud.stateGeneration === version.stateGeneration;
                      return (
                        <article
                          className={`state-version-item cloud${selected ? ' selected' : ''}`}
                          key={`${version.deviceId}:${version.stateGeneration}`}
                        >
                          <div className="state-version-marker">
                            <Icon name="upload" size={14} />
                          </div>
                          <div className="state-version-body">
                            <div className="state-version-title">
                              <strong>{formatDate(version.capturedAt)}</strong>
                              <span className="state-reason">代际 {version.stateGeneration}</span>
                              <span className="state-device-badge">
                                {version.deviceId === session?.deviceId ? '本设备' : '其他设备'}
                              </span>
                            </div>
                            <StateSummary summary={version.summary} />
                            <div className="state-version-size">
                              {REASON_LABELS[version.reason]} · 正文大小{' '}
                              {formatBytes(version.plaintextBytes)}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="button small"
                            disabled={busy || running || launching}
                            title={running || launching ? '请先停止环境' : '恢复此云端版本'}
                            onClick={() => setSelectedCloud(version)}
                          >
                            恢复
                          </button>
                        </article>
                      );
                    })
                  ) : (
                    !cloudError && (
                      <div className="state-versions-empty">
                        <Icon name="upload" size={22} />
                        <strong>云端还没有此环境的版本</strong>
                        <span>停止环境后点击“上传当前登录态”，即可在其他设备选择恢复。</span>
                      </div>
                    )
                  )}
                </div>
                {selectedCloud && (
                  <div className="state-restore-confirmation" aria-label="确认恢复云端登录态版本">
                    <div>
                      <strong>恢复云端代际 {selectedCloud.stateGeneration}？</strong>
                      <p>
                        当前登录态会先自动保存为“恢复前保护”，再从下次启动开始使用所选云端版本。平台仍可能要求重新登录。
                      </p>
                    </div>
                    <div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setSelectedCloud(undefined)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => void restoreCloud()}
                      >
                        确认恢复云端版本
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </div>
      </section>
    </div>
  );
}

function StateSummary({ summary }: { summary: ProfileStateSummary }) {
  return (
    <div className="state-summary" aria-label="登录态内容数量">
      <span>
        <strong>{summary.cookieCount}</strong> Cookie
      </span>
      <span>
        <strong>{summary.originCount}</strong> 站点
      </span>
      <span>
        <strong>{summary.indexedDbCount}</strong> IndexedDB
      </span>
      <span>
        <strong>{summary.opfsFileCount}</strong> OPFS 文件
      </span>
      <span>
        <strong>{summary.openTabCount}</strong> 页面
      </span>
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(value));
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
