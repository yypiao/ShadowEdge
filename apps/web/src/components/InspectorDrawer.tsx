import { useEffect, useState } from 'react';
import type { CloudAccount, CloudProfile, CloudProfileStateMeta } from '@shadowedge/core';
import { cloudApi, formatError, useConsoleStore } from '../store.js';
import { dnaColorsFromSeed, formatSeedCode } from '../lib/fingerprint-helper.js';
import { getLocalBridge } from '../lib/bridge.js';
import { BRAND, brandKernelLabel } from '../lib/brand.js';
import { PlatformChip } from './BrandMark.js';
import { DualLayerRouteDiagram } from './RouteTopology.js';

interface InspectorDrawerProps {
  onLaunch: (profile: CloudProfile) => void;
  onStop: (profileId: string) => void;
  onFocus: (profileId: string) => void;
  onForceTakeover: (profileId: string) => void;
  onOpenEditProfile: (profile: CloudProfile) => void;
  onOpenAddAccount: (profileId: string) => void;
}

type DrawerTab = 'overview' | 'dna' | 'states' | 'vault';

export function InspectorDrawer({
  onLaunch,
  onStop,
  onFocus,
  onForceTakeover,
  onOpenEditProfile,
  onOpenAddAccount,
}: InspectorDrawerProps) {
  const {
    selectedProfileId,
    selectProfile,
    profiles,
    proxies,
    accounts,
    runtimeByProfile,
    pushToast,
    refreshCloudData,
  } = useConsoleStore();
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [busyAction, setBusyAction] = useState(false);
  const [stateHistory, setStateHistory] = useState<CloudProfileStateMeta[]>([]);
  const [loadingStates, setLoadingStates] = useState(false);

  const profile = profiles.find((p) => p.id === selectedProfileId);

  useEffect(() => {
    if (!selectedProfileId || tab !== 'states') return;
    let disposed = false;
    setLoadingStates(true);
    void cloudApi
      .listProfileStates(selectedProfileId)
      .then((list) => {
        if (!disposed) setStateHistory(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!disposed) setLoadingStates(false);
      });
    return () => {
      disposed = true;
    };
  }, [selectedProfileId, tab]);

  useEffect(() => {
    if (!selectedProfileId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        selectProfile(undefined);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const idx = profiles.findIndex((p) => p.id === selectedProfileId);
        if (idx < 0 || profiles.length < 2) return;
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
        e.preventDefault();
        const nextIdx =
          (idx + (e.key === 'ArrowDown' ? 1 : -1) + profiles.length) % profiles.length;
        selectProfile(profiles[nextIdx]!.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedProfileId, profiles, selectProfile]);

  if (!profile) return null;

  const rt = runtimeByProfile[profile.id];
  const isRunning = rt?.status === 'running';
  const isLaunching = rt?.status === 'launching';
  const profileAccounts = accounts.filter((a) => a.profileId === profile.id);
  const dnaColors = dnaColorsFromSeed(profile.fingerprint.seed);

  const handleAutofill = async (account: CloudAccount) => {
    const bridge = getLocalBridge();
    if (!bridge) {
      pushToast('warn', `请在${BRAND.browserNameZh}内运行以启用主进程零明文代填`);
      return;
    }
    setBusyAction(true);
    try {
      const ticket = await cloudApi.issueAutofillTicket(account.id);
      await bridge.invoke('account:autofill', {
        profileId: profile.id,
        accountId: account.id,
        autofillTicket: ticket.autofillTicket,
      });
      pushToast('ok', `已向「${account.label}」完成主进程零明文自动填充`);
      void refreshCloudData();
    } catch (error) {
      pushToast('error', formatError(error));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!window.confirm(`确定将「${profile.name}」移入回收站吗？`)) return;
    setBusyAction(true);
    try {
      await cloudApi.softDeleteProfile(profile.id);
      selectProfile(undefined);
      pushToast('info', `已将「${profile.name}」移入回收站`);
      await refreshCloudData();
    } catch (error) {
      pushToast('error', formatError(error));
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`设备检查器：${profile.name}`}
      onClick={() => selectProfile(undefined)}
    >
      <aside className="glass-panel inspector-drawer" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div
          style={{
            padding: '18px 20px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className="dna-strip" aria-hidden="true">
                {dnaColors.map((c, i) => (
                  <span key={i} className="dna-bar" style={{ background: c }} />
                ))}
              </span>
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {profile.name}
              </h2>
            </div>
            <div className="mono" style={{ marginTop: 6, fontSize: 11, color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <PlatformChip platformTag={profile.platformTag} />
              <span>·</span>
              <span>rev.{profile.revision}</span>
              <span>·</span>
              <span>{brandKernelLabel(profile.kernelVersion)}</span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenEditProfile(profile)}
            >
              编辑配置
            </button>
            {isRunning ? (
              <>
                <button type="button" className="btn btn-sm btn-cyan" onClick={() => onFocus(profile.id)}>
                  聚焦窗口
                </button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => onStop(profile.id)}>
                  停止
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={isLaunching}
                className="btn btn-sm btn-cta"
                onClick={() => onLaunch(profile)}
              >
                {isLaunching ? '启动中…' : '启动设备'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              aria-label="关闭检查器"
              onClick={() => selectProfile(undefined)}
            >
              ×
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div style={{ display: 'flex', gap: 4, padding: '0 20px', borderBottom: '1px solid var(--border-subtle)' }}>
          {(
            [
              ['overview', '概览与链路'],
              ['dna', '指纹 DNA'],
              ['states', '登录态时间轴'],
              ['vault', `凭据 (${profileAccounts.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`subnav-btn${tab === key ? ' active' : ''}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tab === 'overview' && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 12, fontWeight: 650 }}>双层多跳代理拓扑（L1 主链 / L2 备链）</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-cyan"
                    onClick={() => onOpenEditProfile(profile)}
                  >
                    编辑双层链路
                  </button>
                </div>
                <DualLayerRouteDiagram
                  proxies={proxies}
                  proxyId={profile.proxyId}
                  proxyUpstreamIds={profile.proxyUpstreamIds}
                  backupProxyId={profile.backupProxyId}
                  backupProxyUpstreamIds={profile.backupProxyUpstreamIds}
                  failoverEnabled={profile.proxyFailover?.enabled !== false}
                  exitIp={rt?.exitIp}
                  timezone={profile.fingerprint.timezone}
                  proxyStatus={rt?.proxyStatus}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端租约状态</div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                    {profile.lease
                      ? `${profile.lease.holderDisplayName} (${profile.lease.holderDeviceName})`
                      : '空闲（未锁定）'}
                  </div>
                  {profile.lease && (
                    <button
                      type="button"
                      className="btn btn-sm btn-warn"
                      style={{ marginTop: 8 }}
                      onClick={() => onForceTakeover(profile.id)}
                    >
                      管理员强制释放租约
                    </button>
                  )}
                </div>
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>云端登录态代际</div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                    {profile.latestStateGeneration ? `Generation #${profile.latestStateGeneration}` : '尚未上传云端快照'}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 4 }}>
                    AES-256-GCM 托管加密
                  </div>
                </div>
              </div>

              {profile.notes && (
                <div className="surface-card" style={{ padding: 12 }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)', marginBottom: 4 }}>备注</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', whiteSpace: 'pre-wrap' }}>{profile.notes}</div>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, marginTop: 'auto', paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!getLocalBridge()}
                  onClick={() => void getLocalBridge()?.invoke('profile:openDownloadsFolder', profile.id)}
                >
                  打开本地下载目录
                </button>
                <button
                  type="button"
                  disabled={busyAction || isRunning}
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void handleDeleteProfile()}
                >
                  移入回收站
                </button>
              </div>
            </>
          )}

          {tab === 'dna' && (
            <>
              <div className="surface-card" style={{ padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="dna-strip">
                    {dnaColors.map((c, i) => (
                      <span key={i} className="dna-bar" style={{ background: c }} />
                    ))}
                  </span>
                  <div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                      SEED · {formatSeedCode(profile.fingerprint.seed)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                      不可变确定性种子 · Catalog {profile.fingerprint.catalogVersion}
                    </div>
                  </div>
                </div>
                <span className="badge badge-ok mono">DETERMINISTIC</span>
              </div>

              <div className="surface-card mono" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 9, fontSize: 11 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>PLATFORM</span>
                  <span>{profile.fingerprint.platform} / {profile.fingerprint.userAgentData.architecture}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>TIMEZONE</span>
                  <span style={{ color: 'var(--cyan)' }}>{profile.fingerprint.timezone}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>LANGUAGES</span>
                  <span>{profile.fingerprint.languages.join(', ')}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>HARDWARE</span>
                  <span>{profile.fingerprint.hardware.hardwareConcurrency} Cores · {profile.fingerprint.hardware.deviceMemoryGb} GB</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>WEBGL</span>
                  <span style={{ textAlign: 'right' }}>{profile.fingerprint.webgl.renderer}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--ink-3)' }}>NOISE POLICY</span>
                  <span>Canvas:{profile.fingerprint.canvas} · Audio:{profile.fingerprint.audio} · WebRTC:{profile.fingerprint.webrtc.mode}</span>
                </div>
                <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-subtle)', color: 'var(--ink-2)', wordBreak: 'break-all' }}>
                  {profile.fingerprint.userAgent}
                </div>
              </div>
            </>
          )}

          {tab === 'states' && (
            <>
              <div className="surface-card" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontWeight: 650 }}>云端加密登录态版本历史</div>
                  <div style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                    关窗自动捕获 Cookie / LocalStorage / IndexedDB / OPFS 并托管信封加密上传
                  </div>
                </div>
                <span className="badge badge-ok mono">AES-256-GCM</span>
              </div>

              {loadingStates ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  正在加载云端登录态代际记录…
                </div>
              ) : stateHistory.length === 0 ? (
                <div className="surface-card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  暂无云端登录态快照。在客户端内启动并正常关闭一次该设备后，会自动生成 Generation #1。
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {stateHistory.map((item, idx) => (
                    <div
                      key={item.generation}
                      className="surface-card"
                      style={{ padding: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
                    >
                      <div>
                        <div className="mono" style={{ fontWeight: 650, fontSize: 12 }}>
                          v{item.generation} ·{' '}
                          {item.reason === 'restore' ? '版本回滚' : item.reason === 'manual' ? '手动检查点' : '关窗自动快照'}
                          {idx === 0 && (
                            <span className="badge badge-cyan mono" style={{ marginLeft: 8 }}>LATEST</span>
                          )}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 3 }}>
                          Cookies {item.cookieCount} · Origins {item.originCount} · OPFS {item.opfsFileCount} · Tabs {item.openTabCount}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>
                          {item.deviceName} · {item.capturedAt.replace('T', ' ').slice(0, 19)}
                        </div>
                      </div>
                      {idx > 0 && (
                        <button
                          type="button"
                          disabled={busyAction || isRunning}
                          className="btn btn-sm btn-cyan"
                          onClick={async () => {
                            if (!window.confirm(`确定将云端最新登录态回滚到 v${item.generation} 吗？（会以新版本保存，不覆盖历史记录）`)) return;
                            setBusyAction(true);
                            try {
                              const next = await cloudApi.restoreProfileState(profile.id, item.generation);
                              pushToast('ok', `已回滚至 v${item.generation}，生成新云端版本 v${next.generation}`);
                              const updated = await cloudApi.listProfileStates(profile.id);
                              setStateHistory(updated);
                              await refreshCloudData();
                            } catch (err) {
                              pushToast('error', formatError(err));
                            } finally {
                              setBusyAction(false);
                            }
                          }}
                        >
                          回滚此代际
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === 'vault' && (
            <>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--ok-soft)',
                  color: 'var(--ok)',
                  fontSize: 12,
                }}
              >
                安全红线：云端列表仅展示脱敏用户名，明文密码永不回传 Web；点击代填时由本地引擎凭 30 秒单次票据直接通过 CDP 注入页面。
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-sm btn-cta" onClick={() => onOpenAddAccount(profile.id)}>
                  ＋ 新增托管凭据
                </button>
              </div>

              {profileAccounts.length === 0 ? (
                <div className="surface-card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)', fontSize: 12 }}>
                  该店铺尚未绑定登录凭据
                </div>
              ) : (
                profileAccounts.map((acc) => (
                  <div key={acc.id} className="surface-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                      <div>
                        <div style={{ fontWeight: 650 }}>{acc.label}</div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>{acc.siteOrigin}</div>
                      </div>
                      {acc.hasPasskey && <span className="badge badge-cyan mono">PASSKEY</span>}
                    </div>
                    <div className="mono" style={{ fontSize: 12, color: 'var(--ink-2)', display: 'flex', justifyContent: 'space-between' }}>
                      <span>账号：{acc.usernameMasked}</span>
                      <span>{acc.hasTotp ? 'TOTP 已托管' : '未配置 TOTP'}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        disabled={busyAction || !isRunning}
                        className="btn btn-sm btn-cta"
                        style={{ flex: 1 }}
                        onClick={() => void handleAutofill(acc)}
                      >
                        {isRunning ? '主进程零明文自动填充' : '请先启动设备后代填'}
                      </button>
                      <button
                        type="button"
                        disabled={busyAction}
                        className="btn btn-sm btn-danger"
                        onClick={async () => {
                          await cloudApi.deleteAccount(acc.id);
                          pushToast('info', '已删除该账号凭据');
                          await refreshCloudData();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </>
          )}
        </div>

        <div
          className="mono"
          style={{
            padding: '9px 20px',
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--ink-3)',
          }}
        >
          <span>↑↓ 快速切店 · ESC 关闭</span>
          <span>ID: {profile.id.slice(0, 8)}</span>
        </div>
      </aside>
    </div>
  );
}
