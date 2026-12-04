import { useCallback, useEffect, useState } from 'react';
import type { SyncConflictChoice, SyncConflictItem, SyncResourceType } from '@shadowedge/core';
import { TeamDialog } from './TeamDialog.js';
import { Icon } from './Icon.js';
import { errorMessage } from '../store.js';

const RESOURCE_LABELS: Record<SyncResourceType, string> = {
  profile: '浏览器环境',
  proxy: '代理',
  'profile-group': '环境分组',
  'account-credential': '平台账号',
  'rpa-workflow': '自动化流程',
  'rpa-schedule': '定时任务',
  'proxy-resource-route': '备用代理规则',
};

interface PendingChoice {
  item: SyncConflictItem;
  choice: SyncConflictChoice;
}

interface Props {
  onClose: () => void;
  onResolved: (message: string) => Promise<void>;
}

export function SyncConflictDialog({ onClose, onResolved }: Props) {
  const [items, setItems] = useState<SyncConflictItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState<PendingChoice>();
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setItems(await window.shadowedge.api['sync:listConflicts'](undefined));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const confirmResolution = async () => {
    if (!pending || resolving) return;
    setResolving(true);
    setResolveError('');
    try {
      const result = await window.shadowedge.api['sync:resolveConflict']({
        resourceType: pending.item.resourceType,
        resourceId: pending.item.resourceId,
        choice: pending.choice,
      });
      const remaining = items.filter((item) => item.resourceType !== pending.item.resourceType
        || item.resourceId !== pending.item.resourceId);
      setItems(remaining);
      setPending(undefined);
      const action = pending.choice === 'local' ? '已保留本地版本，并加入下次同步上传队列' : '已使用云端版本覆盖本机配置';
      if (result.remainingConflicts === 0) {
        await onResolved(`${action}，全部冲突已处理。`);
        onClose();
      } else {
        await onResolved(`${action}，还有 ${result.remainingConflicts} 项冲突待处理。`);
      }
    } catch (error) {
      setResolveError(errorMessage(error));
    } finally {
      setResolving(false);
    }
  };

  const title = pending ? '确认冲突处理方式' : '处理同步冲突';
  const description = pending
    ? '这一步会覆盖其中一个版本，请确认后继续。'
    : '同一配置在本机和云端都被修改，同步已暂时跳过该项。请逐项选择最终保留的版本。';

  return (
    <TeamDialog title={title} description={description} className="sync-conflict-dialog"
      busy={resolving} onClose={onClose}
      footer={pending ? <div className="sync-conflict-footer">
        <button type="button" className="button" autoFocus disabled={resolving} onClick={() => { setPending(undefined); setResolveError(''); }}>返回选择</button>
        <button type="button" className={pending.choice === 'remote' ? 'button danger' : 'button primary'}
          disabled={resolving} onClick={() => void confirmResolution()}>
          {resolving ? '处理中…' : pending.choice === 'local' ? '确认保留本地版本' : '确认覆盖本机配置'}
        </button>
      </div> : <div className="sync-conflict-footer">
        {loadError && <button type="button" className="button" disabled={loading} onClick={() => void load()}>重新加载</button>}
        <button type="button" className="button primary" data-dialog-initial disabled={resolving} onClick={onClose}>完成</button>
      </div>}>
      {pending ? <Confirmation pending={pending} error={resolveError} /> : <>
        <div className="sync-conflict-note">
          <Icon name="shield" size={15} />
          <span>保留本地后，修改会在下次联网同步时上传；使用云端会立即覆盖本机对应内容。处理云端版本前请停止全部运行中的环境。</span>
        </div>
        {loading && <div className="sync-conflict-state" role="status">正在读取冲突详情…</div>}
        {!loading && loadError && <div className="sync-conflict-state error" role="alert">
          <Icon name="alert" size={22} />
          <strong>暂时无法读取冲突详情</strong>
          <p>{loadError}</p>
          <button type="button" className="button" onClick={() => void load()}>重试</button>
        </div>}
        {!loading && !loadError && items.length === 0 && <div className="sync-conflict-state" role="status">
          <Icon name="check" size={24} />
          <strong>没有待处理的冲突</strong>
          <p>配置同步可以继续进行。</p>
        </div>}
        {!loading && !loadError && items.length > 0 && <div className="sync-conflict-list">
          {items.map((item) => <article className="sync-conflict-item" key={`${item.resourceType}:${item.resourceId}`}>
            <header>
              <strong>{RESOURCE_LABELS[item.resourceType]}</strong>
              <span>发现于 {new Date(item.detectedAt).toLocaleString()}</span>
            </header>
            <div className="conflict-versions">
              <VersionCard side="local" version={item.local}
                actionLabel="保留本地版本" onChoose={() => { setPending({ item, choice: 'local' }); setResolveError(''); }} />
              <VersionCard side="remote" version={item.remote}
                actionLabel="使用云端版本" actionDisabled={!item.remote.readable}
                disabledReason={!item.remote.readable ? '请先恢复同步密钥，或选择保留本地版本' : undefined}
                onChoose={() => { setPending({ item, choice: 'remote' }); setResolveError(''); }} />
            </div>
          </article>)}
        </div>}
      </>}
    </TeamDialog>
  );
}

function VersionCard({ side, version, actionLabel, actionDisabled, disabledReason, onChoose }: {
  side: 'local' | 'remote';
  version: SyncConflictItem['local'];
  actionLabel: string;
  actionDisabled?: boolean;
  disabledReason?: string;
  onChoose: () => void;
}) {
  return (
    <section className={`conflict-version ${side}`}>
      <div className="conflict-version-heading">
        <span>{side === 'local' ? '这台设备' : '云端'}</span>
        {version.deleted && <em>已删除</em>}
      </div>
      <strong>{version.name}</strong>
      {version.detail && <p>{version.detail}</p>}
      {version.updatedAt && <time>{new Date(version.updatedAt).toLocaleString()}</time>}
      {disabledReason && <small>{disabledReason}</small>}
      <button type="button" className="button small" disabled={actionDisabled} title={disabledReason} onClick={onChoose}>{actionLabel}</button>
    </section>
  );
}

function Confirmation({ pending, error }: { pending: PendingChoice; error: string }) {
  const local = pending.choice === 'local';
  const version = local ? pending.item.local : pending.item.remote;
  return (
    <div className="sync-conflict-confirmation">
      <div className={`conflict-confirmation-icon ${local ? 'local' : 'remote'}`}><Icon name="alert" size={23} /></div>
      <h4>{local ? '保留本机版本并覆盖云端？' : '使用云端版本覆盖本机？'}</h4>
      <p>{local
        ? '冲突项会标记为“以本机为准”，并在下次同步时上传。云端现有版本将被替换。'
        : '本机当前内容会被云端版本替换；如果选择云端删除版本，本机对应配置也会被删除。此操作无法撤销。'}</p>
      <div className="conflict-confirmation-summary">
        <span>{local ? '本机版本' : '云端版本'}</span>
        <strong>{version.name}</strong>
        {version.detail && <p>{version.detail}</p>}
      </div>
      {error && <p role="alert" className="form-message danger">{error}</p>}
    </div>
  );
}
