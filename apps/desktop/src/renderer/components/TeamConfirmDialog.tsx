import { useState, type ReactNode } from 'react';
import { TeamDialog } from './TeamDialog.js';
import { errorMessage } from '../store.js';

interface Props {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  offline?: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export function TeamConfirmDialog({ title, description, children, confirmLabel, offline = false, onClose, onConfirm }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (offline) throw new Error('当前离线，恢复网络后才能继续。');
      await onConfirm();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <TeamDialog title={title} busy={busy} className="team-confirm-dialog" onClose={onClose}
      footer={<div className="team-dialog-footer-actions">
        <button type="button" className="button small" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="button danger small" disabled={busy || offline} onClick={() => void confirm()}>
          {busy ? '处理中…' : confirmLabel}
        </button>
      </div>}>
      <div className="team-confirm-content">{description}{children}</div>
      {offline && <p role="status" className="form-message warning team-form-error">当前离线，恢复网络后才能执行此操作。</p>}
      {error && <p role="alert" className="form-message danger team-form-error">{error}</p>}
    </TeamDialog>
  );
}
