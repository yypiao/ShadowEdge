import { useState } from 'react';
import type { WorkspaceBackupPreviewResult, WorkspaceBackupSummary } from '@shadowedge/core';
import { Icon } from './Icon.js';
import { toastError, useStore } from '../store.js';

interface Props {
  onClose: () => void;
  onRestored: () => void;
}

const SUMMARY_FIELDS: Array<{ key: keyof WorkspaceBackupSummary; label: string }> = [
  { key: 'profileCount', label: '环境' },
  { key: 'groupCount', label: '分组' },
  { key: 'proxyCount', label: '代理' },
  { key: 'accountCount', label: '账号凭据' },
  { key: 'passkeyCount', label: 'Passkey' },
  { key: 'workflowCount', label: '工作流' },
  { key: 'scheduleCount', label: '定时任务' },
  { key: 'routeCount', label: '固定路由' },
];

export function WorkspaceBackupDialog({ onClose, onRestored }: Props) {
  const profiles = useStore((state) => state.profiles);
  const [mode, setMode] = useState<'export' | 'restore'>('export');
  const [passphrase, setPassphrase] = useState('');
  const [includeLoginState, setIncludeLoginState] = useState(false);
  const [preview, setPreview] = useState<WorkspaceBackupPreviewResult>();
  const [replaceLocal, setReplaceLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedPath, setSavedPath] = useState<string>();
  const runningCount = profiles.filter((profile) => profile.status === 'running' || profile.status === 'launching').length;

  const switchMode = (next: 'export' | 'restore') => {
    if (busy) return;
    setMode(next);
    setPreview(undefined);
    setReplaceLocal(false);
    setSavedPath(undefined);
  };

  const exportBackup = async () => {
    const result = await window.shadowedge.api['workspace:exportBackup']({ passphrase, includeLoginState });
    if (!result.saved) {
      useStore.getState().toast('info', '已取消保存工作区备份');
      return;
    }
    setSavedPath(result.path ?? '已保存到所选位置');
    useStore.getState().toast('info', `工作区备份已保存：${result.summary.profileCount} 个环境，${result.summary.loginStateCount} 份登录态`);
  };

  const previewBackup = async () => {
    const result = await window.shadowedge.api['workspace:previewBackup']({ passphrase });
    if (!result.opened) {
      useStore.getState().toast('info', '已取消选择备份文件');
      return;
    }
    setPreview(result);
    setReplaceLocal(false);
  };

  const restoreBackup = async () => {
    if (!preview?.ticket || !replaceLocal) return;
    const result = await window.shadowedge.api['workspace:restoreBackup']({
      ticket: preview.ticket,
      replaceLocal,
    });
    if (result.restored) {
      useStore.getState().toast('info', `工作区已恢复：${result.summary.profileCount} 个环境，${result.summary.accountCount} 条账号凭据`);
      onRestored();
      onClose();
    }
  };

  const submit = async (forcePreview = false) => {
    if (passphrase.length < 12) return;
    setBusy(true);
    try {
      if (mode === 'export') await exportBackup();
      else if (forcePreview || !preview?.opened) await previewBackup();
      else await restoreBackup();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  if (savedPath) {
    return (
      <div className="dialog-backdrop workspace-backup-backdrop">
        <section className="dialog-panel workspace-backup-dialog backup-success" role="dialog" aria-modal="true" aria-label="工作区备份已保存">
          <div className="backup-success-icon"><Icon name="check" size={25} /></div>
          <h3>本地加密备份已保存</h3>
          <p>请妥善保管备份文件和口令。口令遗失后无法恢复，文件不会自动上传。</p>
          <div className="backup-path"><Icon name="folder" size={15} /><span>{savedPath}</span></div>
          <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>完成</button></div>
        </section>
      </div>
    );
  }

  const summary = preview?.backup?.summary;
  return (
    <div className="dialog-backdrop workspace-backup-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <form className="dialog-panel workspace-backup-dialog" role="dialog" aria-modal="true" aria-label="工作区备份与恢复"
        onSubmit={(event) => { event.preventDefault(); void submit(); }} onClick={(event) => event.stopPropagation()}>
        <div className="workspace-backup-heading">
          <div className="workspace-backup-heading-icon"><Icon name="shield" size={21} /></div>
          <div><h3>工作区备份与恢复</h3><p>一次保护全部核心配置，灾难恢复更有把握。</p></div>
        </div>
        <div className="segmented workspace-backup-tabs" aria-label="备份操作">
          <button type="button" className={mode === 'export' ? 'active' : ''} disabled={busy} onClick={() => switchMode('export')}><Icon name="download" size={13} />导出备份</button>
          <button type="button" className={mode === 'restore' ? 'active' : ''} disabled={busy} onClick={() => switchMode('restore')}><Icon name="upload" size={13} />恢复工作区</button>
        </div>
        <div className="inline-notice"><Icon name="shield" size={14} /><span>只生成本地加密文件，不会上传。环境、分组、代理、账号、自动化与固定路由均包含在备份中。</span></div>

        {mode === 'export' ? (
          <label className="check-setting workspace-login-option">
            <input type="checkbox" checked={includeLoginState} disabled={busy} onChange={(event) => setIncludeLoginState(event.target.checked)} />
            <span><strong>同时包含浏览器登录态（可选）</strong><small>包含 Cookie、站点数据、上次页面和历史记录。默认不勾选，运行中的环境会捕获当前状态。</small></span>
          </label>
        ) : summary ? (
          <div className="workspace-backup-preview" aria-label="备份内容预览">
            <div className="backup-preview-title"><div><strong>备份内容预览</strong><span>{formatDate(preview.backup!.createdAt)}</span></div><span className={preview.backup!.includesLoginState ? 'backup-state-badge included' : 'backup-state-badge'}>{preview.backup!.includesLoginState ? `含 ${summary.loginStateCount} 份登录态` : '不含登录态'}</span></div>
            <div className="backup-summary-grid">
              {SUMMARY_FIELDS.map((field) => <div key={field.key}><strong>{summary[field.key]}</strong><span>{field.label}</span></div>)}
            </div>
            {preview.backup!.includesLoginState && <div className="backup-cookie-note">共保护 {summary.cookieCount} 个 Cookie；秘密仅在主进程中短暂解封。</div>}
          </div>
        ) : (
          <div className="workspace-restore-intro"><Icon name="upload" size={19} /><div><strong>先预览，再决定是否恢复</strong><p>选择 .sebackup 文件并验证口令后，这里会显示备份内容，不会立即修改当前工作区。</p></div></div>
        )}

        <label className="workspace-passphrase">备份口令
          <input aria-label="工作区备份口令" type="password" required minLength={12} autoComplete="off" autoFocus
            disabled={busy} value={passphrase} onChange={(event) => setPassphrase(event.target.value)} placeholder="至少 12 个字符" />
          <small>{mode === 'export' ? '请使用独立且可妥善保管的口令，遗失后无法找回。' : '输入创建此备份时使用的口令。'}</small>
        </label>

        {mode === 'restore' && preview?.opened && (
          <div className="workspace-replace-confirmation">
            <div className="inline-notice warning"><Icon name="alert" size={14} /><span>恢复将替换当前 {preview.currentProfileCount} 个正常环境及其配置，并清空现有回收站。建议先导出当前工作区。</span></div>
            {runningCount > 0 && <div className="workspace-running-warning">仍有 {runningCount} 个环境正在运行或启动，请全部停止后再恢复。</div>}
            <label className="check-setting"><input type="checkbox" checked={replaceLocal} disabled={busy} onChange={(event) => setReplaceLocal(event.target.checked)} /><span><strong>我已备份，并确认用此文件替换当前工作区</strong></span></label>
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          {mode === 'restore' && preview?.opened && <button type="button" disabled={busy} onClick={() => void submit(true)}>重新选择</button>}
          <button type="submit" disabled={busy || passphrase.length < 12 || (mode === 'restore' && Boolean(preview?.opened) && (!replaceLocal || runningCount > 0))}>
            {busy ? '处理中…' : mode === 'export' ? '加密并保存到本机' : preview?.opened ? '确认替换并恢复' : '选择备份并预览'}
          </button>
        </div>
      </form>
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}
