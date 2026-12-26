import { useEffect, useRef, useState } from 'react';
import type { BrowserProfile, OrganizationMemberView } from '@shadowedge/core';
import { toastError, useStore } from '../store.js';
import { useDialogFocus } from './useDialogFocus.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
  onTransferred: (updated: BrowserProfile) => void;
}

export function TransferProfileDialog({ profile, onClose, onTransferred }: Props) {
  const [members, setMembers] = useState<OrganizationMemberView[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [toUserId, setToUserId] = useState('');
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);

  useEffect(() => {
    let cancelled = false;
    window.shadowedge.api['organization:listMembers'](undefined)
      .then((directory) => {
        if (cancelled) return;
        const active = directory.members.filter((member) => member.membership.status === 'active');
        setMembers(active);
        setMembersLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setMembersLoaded(true);
      });
    return () => { cancelled = true; };
  }, []);

  const submit = async () => {
    if (submittingRef.current) return;
    const target = toUserId.trim();
    if (!target) {
      useStore.getState().toast('warn', '请选择或填写目标成员 ID');
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      const updated = await window.shadowedge.api['profile:transfer']({
        profileId: profile.id,
        toUserId: target,
      });
      useStore.getState().toast('info', `已将窗口「${profile.name}」转移给 ${target}`);
      onTransferred(updated);
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
      submittingRef.current = false;
    }
  };

  return (
    <div className="dialog-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <form
        ref={dialogRef}
        className="dialog-panel bit-mini-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="转移窗口给他人"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="bit-mini-dialog-header">
          <h3>转移窗口给他人</h3>
          <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}>✕</button>
        </div>
        <p className="bit-mini-dialog-desc">
          将窗口「{profile.name}」的归属人（当前：{profile.ownerId}）转移给其他成员。该操作会写入审计日志。
        </p>
        {members.length > 0 && (
          <label className="bit-field">
            <span>选择团队成员</span>
            <select
              aria-label="选择目标成员"
              value={toUserId}
              onChange={(event) => setToUserId(event.target.value)}
            >
              <option value="">请选择成员…</option>
              {members.map((member) => (
                <option key={member.membership.id} value={member.membership.userId}>
                  {member.displayName || member.email}（{member.membership.role}）
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="bit-field">
          <span>目标成员 ID{membersLoaded && members.length === 0 ? '（未登录团队时可手动填写）' : ''}</span>
          <input
            aria-label="目标成员 ID"
            required
            value={toUserId}
            maxLength={120}
            onChange={(event) => setToUserId(event.target.value)}
            placeholder="输入目标成员 User ID"
          />
        </label>
        <div className="bit-mini-dialog-footer">
          <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? '转移中…' : '确认转移'}
          </button>
        </div>
      </form>
    </div>
  );
}
