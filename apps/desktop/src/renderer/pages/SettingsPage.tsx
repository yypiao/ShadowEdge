import { useEffect, useState } from 'react';
import type { KernelDistributionStatus, KernelRuntimeStatus } from '@shadowedge/core';
import { AccountSyncPanel } from '../components/AccountSyncPanel.js';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { toastError, useStore } from '../store.js';

const SOURCE_LABEL = { configured: '用户配置', environment: '环境变量', installed: '标准安装目录', none: '未发现' } as const;

export function SettingsPage() {
  const { toast } = useStore();
  const [status, setStatus] = useState<KernelRuntimeStatus>();
  const [distribution, setDistribution] = useState<KernelDistributionStatus>();
  const [path, setPath] = useState('');
  const [strict, setStrict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [packageBusy, setPackageBusy] = useState(false);

  useEffect(() => {
    window.shadowedge.api['kernel:getStatus'](undefined).then((current) => {
      setStatus(current); setPath(current.executablePath ?? ''); setStrict(current.fallbackPolicy === 'require-chromium-cdp');
    }).catch(toastError);
    window.shadowedge.api['kernelDistribution:status'](undefined).then(setDistribution).catch(toastError);
  }, []);

  const installPackage = async () => {
    setPackageBusy(true);
    try {
      const result = await window.shadowedge.api['kernelDistribution:install'](undefined);
      setDistribution(result.status); await refreshRuntime();
      toast('info', result.installed ? `内核 ${result.status.activeVersion} 已验签并激活；已有环境仍使用各自固定版本` : '已取消安装');
    } catch (error) { toastError(error); }
    finally { setPackageBusy(false); }
  };
  const activate = async (version: string) => {
    setPackageBusy(true);
    try {
      const next = await window.shadowedge.api['kernelDistribution:activate']({ version });
      setDistribution(next); await refreshRuntime();
      toast('info', `全局默认版本已切换为 ${version}；已有固定版本环境不变`);
    } catch (error) { toastError(error); }
    finally { setPackageBusy(false); }
  };
  const refreshRuntime = async () => { setStatus(await window.shadowedge.api['kernel:getStatus'](undefined)); };
  const save = async () => {
    setSaving(true);
    try {
      const next = await window.shadowedge.api['kernel:configure']({ executablePath: path.trim() || undefined, fallbackPolicy: strict ? 'require-chromium-cdp' : 'allow-patchright' });
      setStatus(next); setPath(next.executablePath ?? '');
      toast('info', next.available ? '内核配置已保存，下次启动环境生效' : '配置已保存，但当前未发现可用内核');
    } catch (error) { toastError(error); }
    finally { setSaving(false); }
  };

  return (
    <div className="content-container settings-container">
      <PageHeader eyebrow="PREFERENCES" title="设置" description="管理账号同步、浏览器内核与本地工作空间的安全选项。" />
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          <a href="#account-sync"><Icon name="shield" size={16} /><span>账号与云同步</span></a>
          <a href="#browser-kernel"><Icon name="cpu" size={16} /><span>浏览器内核</span></a>
          <a href="#kernel-packages"><Icon name="download" size={16} /><span>离线内核包</span></a>
        </nav>
        <div className="settings-content">
          <section id="account-sync"><AccountSyncPanel /></section>
          <section id="browser-kernel" className="surface-card settings-card">
            <div className="section-heading"><div><h3 className="section-title">浏览器内核</h3><p className="section-description">配置环境启动时使用的 Chromium 运行时</p></div><span className={`status-pill ${status?.available ? 'success' : 'danger'}`}><span className="status-dot" />{status?.available ? '自研内核可用' : '未发现自研内核'}</span></div>
            <div className="setting-row"><div><strong>运行时来源</strong><p>{status ? SOURCE_LABEL[status.source] : '正在检测…'}</p></div><Icon name="cpu" size={18} /></div>
            <label className="field">Chromium 可执行文件绝对路径<input className="input" value={path} onChange={(event) => setPath(event.target.value)} placeholder="留空则使用环境变量或标准安装目录" /></label>
            <div className="resolved-path"><span>实际解析路径</span><code>{status?.resolvedExecutablePath ?? '无'}</code></div>
            <label className="check-setting"><input type="checkbox" checked={strict} onChange={(event) => setStrict(event.target.checked)} /><span><strong>启用严格模式</strong><small>自研内核不可用时拒绝启动，不回退 Patchright</small></span></label>
            <div className="form-footer"><span /><button type="button" className="button primary" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存内核设置'}</button></div>
          </section>

          <section id="kernel-packages" className="surface-card settings-card">
            <div className="section-heading"><div><h3 className="section-title">离线签名内核包</h3><p className="section-description">验签安装与版本回滚，已有环境保持固定版本</p></div><Icon name="download" size={18} /></div>
            <div className="package-summary"><div><span>当前版本</span><strong>{distribution?.activeVersion ?? '未安装'}</strong></div><div><span>可信公钥</span><strong className={distribution?.trustedKeyConfigured ? 'text-success' : 'text-warning'}>{distribution?.trustedKeyConfigured ? '已配置' : '未配置'}</strong></div></div>
            <div className="inline-notice"><Icon name="alert" size={14} />安装和切换前会重新验签并逐文件校验，请先停止所有环境。</div>
            <button type="button" className="button" disabled={packageBusy} onClick={() => void installPackage()}><Icon name="upload" size={14} />{packageBusy ? '处理中…' : '选择内核 ZIP 并安装'}</button>
            {distribution && distribution.installations.length > 0 && <div className="installation-list">{distribution.installations.map((installation) => (
              <div key={installation.version} className="installation-row"><div className="resource-icon"><Icon name="cpu" size={16} /></div><div className="installation-name"><strong>{installation.version}</strong><span>{installation.platform} / {installation.arch}</span></div>{installation.active ? <span className="status-pill success">当前版本</span> : <button type="button" className="button small" disabled={packageBusy} onClick={() => void activate(installation.version)}>回滚到此版本</button>}</div>
            ))}</div>}
          </section>
        </div>
      </div>
    </div>
  );
}
