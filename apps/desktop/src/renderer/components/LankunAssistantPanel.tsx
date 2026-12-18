import { useCallback, useEffect, useState } from 'react';
import type { LankunAgentStatus } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError, useStore } from '../store.js';

const PHASE_LABELS: Record<LankunAgentStatus['phase'], { label: string; tone: string }> = {
  disabled: { label: '已关闭', tone: '' },
  unpaired: { label: '等待配对', tone: 'warning' },
  starting: { label: '正在启动', tone: 'warning' },
  idle: { label: '运行中', tone: 'success' },
  busy: { label: '正在执行任务', tone: 'success' },
  offline: { label: '云端连接异常', tone: 'warning' },
  unauthorized: { label: '需要重新配对', tone: 'danger' },
  error: { label: '需要检查', tone: 'danger' },
};

export function LankunAssistantPanel() {
  const { toast } = useStore();
  const [status, setStatus] = useState<LankunAgentStatus>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [apiBase, setApiBase] = useState('');
  const [code, setCode] = useState('');
  const [confirmUnbind, setConfirmUnbind] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await window.shadowedge.api['lankunAgent:getStatus'](undefined);
      setStatus(next);
      setApiBase((current) => current || next.apiBase);
      setLoadError(false);
    } catch (error) {
      setLoadError(true);
      toastError(error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.shadowedge.on['lankunAgent:statusChanged']((next) => {
      setStatus(next);
      setApiBase((current) => current || next.apiBase);
    });
  }, [refresh]);

  const run = async (operation: () => Promise<LankunAgentStatus>, success?: string) => {
    setBusy(true);
    try {
      const next = await operation();
      setStatus(next);
      if (success) toast('info', success);
    } catch (error) {
      toastError(error);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const enabled = status?.enabled ?? false;
  const phase = status ? PHASE_LABELS[status.phase] : PHASE_LABELS.disabled;
  const current = status?.currentExecution;

  return (
    <div className="surface-card settings-card lankun-assistant-card">
      <div className="section-heading">
        <div>
          <h3 className="section-title">Lankun 发布助手</h3>
          <p className="section-description">接收云端排期；所有国家和店铺的任务在这台电脑上严格排队，一次只执行一个</p>
        </div>
        <label className="lankun-enable-switch">
          <input
            type="checkbox"
            role="switch"
            aria-label="开启 Lankun 发布助手"
            checked={enabled}
            disabled={loading || busy || !status}
            onChange={(event) => void run(
              () => window.shadowedge.api['lankunAgent:setEnabled']({ enabled: event.target.checked }),
              event.target.checked ? 'Lankun 发布助手已开启' : '已关闭新任务接收',
            )}
          />
          <span className="lankun-switch-track" aria-hidden="true"><span /></span>
          <span>{enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      {status?.configurationError && (
        <div className="inline-notice" role="alert">
          <Icon name="alert" size={14} />
          <span>助手配置文件已损坏，已安全关闭，不影响 JUNJIE 其它功能。请重新开启并配对。</span>
        </div>
      )}

      {loading ? (
        <p className="form-hint" role="status">正在读取助手状态…</p>
      ) : loadError || !status ? (
        <div className="inline-notice" role="alert">
          <Icon name="alert" size={14} />
          <span>暂时无法读取助手状态，请重试。</span>
          <button type="button" className="button small" onClick={() => void refresh()}>重新检查</button>
        </div>
      ) : !enabled ? (
        <div className="lankun-disabled-note">
          <Icon name="shield" size={17} />
          <div>
            <strong>默认不接收任务</strong>
            <p>只有主动开启并完成设备配对后，才会连接 Lankun 云端。关闭后不再领取新任务；如果当前任务正在执行，会先完成当前任务，避免中断造成重复发布风险。</p>
          </div>
        </div>
      ) : !status.paired ? (
        <div className="lankun-enroll">
          <div className="lankun-guidance">
            <strong>配对这台电脑</strong>
            <p>先在 Lankun 的“发布日程 → 浏览器连接 → 添加电脑”生成一次性配对码，再在这里完成配对。</p>
          </div>
          <label className="lankun-field">
            <span>Lankun 服务地址</span>
            <input
              className="input"
              value={apiBase}
              onChange={(event) => setApiBase(event.target.value)}
              placeholder="https://你的-lankun-服务地址"
              autoComplete="url"
              spellCheck={false}
            />
          </label>
          <label className="lankun-field">
            <span>一次性配对码</span>
            <input
              className="input code-input"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="粘贴页面生成的配对码"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="inline-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || apiBase.trim().length === 0 || code.trim().length < 8}
              onClick={() => void run(async () => {
                const next = await window.shadowedge.api['lankunAgent:enroll']({
                  apiBase: apiBase.trim(),
                  code: code.trim(),
                });
                setCode('');
                return next;
              }, '配对成功，请在 Lankun 设备卡片中绑定允许使用的浏览器实例')}
            >
              {busy ? '正在配对…' : '配对这台电脑'}
            </button>
          </div>
        </div>
      ) : (
        <div className="lankun-session">
          <div className="lankun-status-row">
            <span className={`status-pill ${phase.tone}`}><span className="status-dot" />{phase.label}</span>
            <span className="lankun-device-id">设备 ID：{status.deviceId}</span>
            <button
              type="button"
              className="button small"
              disabled={busy}
              onClick={() => void refresh()}
            >刷新状态</button>
          </div>

          {status.message && (
            <p className={`form-message ${status.phase === 'offline' || status.phase === 'error' ? 'warning' : ''}`} role="status">
              {status.message}
            </p>
          )}

          <div className="lankun-overview">
            <div><span>云端地址</span><strong>{status.apiBase}</strong></div>
            <div><span>最近心跳</span><strong>{status.lastHeartbeatAt ? new Date(status.lastHeartbeatAt).toLocaleString() : '尚未连接'}</strong></div>
            <div>
              <span>JUNJIE 连接</span>
              <strong>{status.bridgeReachable === undefined ? '尚未检查' : status.bridgeReachable ? `可发现 ${status.bridgeProfileNames.length} 个环境` : '未发现可用环境'}</strong>
            </div>
            <div><span>新任务领取</span><strong>{status.acceptingJobs ? '允许' : '已暂停'}</strong></div>
          </div>

          {current && (
            <div className="lankun-current" role="status">
              <Icon name="activity" size={16} />
              <div>
                <strong>
                  {[current.region, current.shopId].filter(Boolean).join(' · ') || '正在执行发布任务'}
                </strong>
                <span>
                  {current.jobId ? `任务 ${current.jobId}` : `执行 ${current.executionId}`}
                  {current.step ? ` · ${current.step}` : ''}
                </span>
              </div>
            </div>
          )}

          <div className="inline-actions">
            <button
              type="button"
              className={status.acceptingJobs ? 'button' : 'button primary'}
              disabled={busy || Boolean(current)}
              title={current ? '当前任务结束后可切换' : undefined}
              onClick={() => void run(() => window.shadowedge.api['lankunAgent:setAcceptingJobs']({
                accepting: !status.acceptingJobs,
              }), status.acceptingJobs ? '已暂停领取新任务；当前任务会继续完成' : '已恢复领取新任务')}
            >
              {status.acceptingJobs ? '暂停领取新任务' : '恢复领取新任务'}
            </button>
            {!confirmUnbind ? (
              <button type="button" className="button ghost danger-text" disabled={busy || Boolean(current)}
                onClick={() => setConfirmUnbind(true)}>清除本机配对</button>
            ) : (
              <span className="lankun-unbind-confirm">
                <span>确认清除？云端设备记录仍需在 Lankun 页面撤销。</span>
                <button type="button" className="button danger small" disabled={busy}
                  onClick={() => void run(async () => {
                    const next = await window.shadowedge.api['lankunAgent:unbind'](undefined);
                    setConfirmUnbind(false);
                    return next;
                  }, '本机配对已清除')}>确认清除</button>
                <button type="button" className="button small" disabled={busy}
                  onClick={() => setConfirmUnbind(false)}>取消</button>
              </span>
            )}
          </div>
          <p className="form-hint">还需在 Lankun 的设备卡片中勾选允许使用的 JUNJIE 浏览器实例；未绑定实例时不会领取任务。设备 Token 已加密保存在本机。</p>
        </div>
      )}
    </div>
  );
}
