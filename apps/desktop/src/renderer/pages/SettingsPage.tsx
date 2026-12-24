import { useCallback, useEffect, useState } from 'react';
import type { AuthSessionInfo, KernelDistributionStatus, KernelRuntimeStatus } from '@shadowedge/core';
import { AccountSyncPanel } from '../components/AccountSyncPanel.js';
import { Icon } from '../components/Icon.js';
import { KernelUpdatePanel } from '../components/KernelUpdatePanel.js';
import { LankunAssistantPanel } from '../components/LankunAssistantPanel.js';
import { PageHeader } from '../components/PageHeader.js';
import { toastError, useStore } from '../store.js';

interface SettingsPageProps {
  onAuthenticated?: (session: AuthSessionInfo, message: string) => void;
}

export function SettingsPage({ onAuthenticated }: SettingsPageProps = {}) {
  const { toast } = useStore();
  const [runtime, setRuntime] = useState<KernelRuntimeStatus>();
  const [distribution, setDistribution] = useState<KernelDistributionStatus>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [packageBusy, setPackageBusy] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);

  const exportDiagnostics = async () => {
    setDiagBusy(true);
    try {
      const res = await window.shadowedge.api['app:exportDiagnostics'](undefined);
      const blob = new Blob([res.jsonContent], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `shadowedge-diagnostics-${res.generatedAt.slice(0, 19).replace(/[:T]/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('info', `已导出脱敏诊断包（含 ${res.recentAuditCount} 条脱敏审计日志，无任何密码/Cookie）`);
    } catch (error) {
      toastError(error);
    } finally {
      setDiagBusy(false);
    }
  };

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [nextRuntime, nextDistribution] = await Promise.all([
        window.shadowedge.api['kernel:getStatus'](undefined),
        window.shadowedge.api['kernelDistribution:status'](undefined),
      ]);
      setRuntime(nextRuntime);
      setDistribution(nextDistribution);
    } catch (error) {
      setLoadError(true);
      toastError(error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  const refreshRuntime = async () => {
    const [nextRuntime, nextDistribution] = await Promise.all([
      window.shadowedge.api['kernel:getStatus'](undefined),
      window.shadowedge.api['kernelDistribution:status'](undefined),
    ]);
    setRuntime(nextRuntime);
    setDistribution(nextDistribution);
  };

  const installPackage = async () => {
    setPackageBusy(true);
    try {
      const result = await window.shadowedge.api['kernelDistribution:install'](undefined);
      setDistribution(result.status);
      await refreshRuntime();
      toast('info', result.installed ? `内核 ${result.status.activeVersion} 已验签并激活；已有环境仍使用各自固定版本` : '已取消安装');
    } catch (error) { toastError(error); }
    finally { setPackageBusy(false); }
  };

  const activate = async (version: string) => {
    setPackageBusy(true);
    try {
      const next = await window.shadowedge.api['kernelDistribution:activate']({ version });
      setDistribution(next);
      await refreshRuntime();
      toast('info', `全局默认版本已切换为 ${version}；已有固定版本环境不变`);
    } catch (error) { toastError(error); }
    finally { setPackageBusy(false); }
  };

  const kernelLabel = !runtime?.available
    ? '未检测到'
    : runtime.source === 'installed' && distribution?.activeVersion
      ? distribution.activeVersion
      : '随应用提供';

  return (
    <div className="content-container settings-container">
      <PageHeader eyebrow="PREFERENCES" title="设置" description="管理账号同步与浏览器运行环境。" />
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          <a href="#account-sync"><Icon name="shield" size={16} /><span>账号与云同步</span></a>
          <a href="#lankun-assistant"><Icon name="upload" size={16} /><span>Lankun 发布</span></a>
          <a href="#browser-kernel"><Icon name="cpu" size={16} /><span>浏览器内核</span></a>
          <a href="#diagnostics"><Icon name="activity" size={16} /><span>脱敏诊断包</span></a>
        </nav>
        <div className="settings-content">
          <section id="account-sync"><AccountSyncPanel onAuthenticated={onAuthenticated} /></section>
          <section id="lankun-assistant"><LankunAssistantPanel /></section>
          <section id="browser-kernel" className="surface-card settings-card">
            <div className="section-heading">
              <div><h3 className="section-title">浏览器内核</h3><p className="section-description">用于打开和运行环境，已有环境会继续使用其固定版本</p></div>
              {loading ? <span className="status-pill warning">正在检查</span> : !loadError && runtime && <span className={`status-pill ${runtime.available ? 'success' : 'danger'}`}><span className="status-dot" />{runtime.available ? '可正常使用' : '需要技术支持'}</span>}
            </div>
            {loading ? <p className="form-hint" role="status">正在检查浏览器内核…</p> : loadError ? (
              <div className="inline-notice kernel-load-error" role="alert"><Icon name="alert" size={14} /><span>暂时无法读取内核状态，请重试。</span><button type="button" className="button small" onClick={() => void loadStatus()}>重新检查</button></div>
            ) : (
              <>
                <div className="kernel-overview">
                  <div><span>当前内核</span><strong>{kernelLabel}</strong></div>
                  <div><span>运行状态</span><strong>{runtime?.available ? '可用于启动环境' : '暂不可用，请联系技术支持'}</strong></div>
                </div>
                {runtime && !runtime.available && <p className="form-hint kernel-support-hint">无需手动填写程序路径或修改启动策略，技术支持会协助处理。</p>}
                <KernelUpdatePanel onInstalled={refreshRuntime} />
                <details className="advanced-maintenance">
                  <summary>离线安装与版本回滚<span>供技术支持使用</span></summary>
                  <div className="advanced-maintenance-body">
                    <p className="form-hint">仅在获得可信内核包或技术支持指导时操作。安装和切换前请先停止所有环境。</p>
                    <button type="button" className="button" disabled={packageBusy} onClick={() => void installPackage()}><Icon name="upload" size={14} />{packageBusy ? '处理中…' : '选择内核 ZIP 并安装'}</button>
                    {distribution && distribution.installations.length > 0 && <div className="installation-list">{distribution.installations.map((installation) => (
                      <div key={installation.version} className="installation-row">
                        <div className="resource-icon"><Icon name="cpu" size={16} /></div>
                        <div className="installation-name"><strong>{installation.version}</strong><span>{`安装于 ${new Date(installation.installedAt).toLocaleDateString()}`}</span></div>
                        {installation.active ? <span className="status-pill success">当前版本</span> : <button type="button" className="button small" disabled={packageBusy} onClick={() => void activate(installation.version)}>回滚到此版本</button>}
                      </div>
                    ))}</div>}
                  </div>
                </details>
              </>
            )}
          </section>
          <section id="diagnostics" className="surface-card settings-card">
            <div className="section-heading">
              <div>
                <h3 className="section-title">技术支持与脱敏诊断包</h3>
                <p className="section-description">一键导出系统版本、内核状态、脱敏代理概要与最近 50 条审计日志，自动剔除所有密码、Cookie 与 Token。</p>
              </div>
              <button type="button" className="button" disabled={diagBusy} onClick={() => void exportDiagnostics()}>
                <Icon name="activity" size={14} />{diagBusy ? '导出中…' : '导出脱敏诊断包 (.json)'}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
