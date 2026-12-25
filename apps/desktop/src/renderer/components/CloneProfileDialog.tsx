import { useRef, useState } from 'react';
import type { BrowserProfile } from '@shadowedge/core';
import { toastError, useStore } from '../store.js';
import { useDialogFocus } from './useDialogFocus.js';

interface Props {
  profile: BrowserProfile;
  onClose: () => void;
  onCloned: (created: BrowserProfile[]) => void;
}

export function CloneProfileDialog({ profile, onClose, onCloned }: Props) {
  const [name, setName] = useState(`${profile.name}-副本`);
  const [count, setCount] = useState(1);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose, busy);

  const submit = async () => {
    if (submittingRef.current) return;
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      useStore.getState().toast('warn', '克隆数量必须是 1–20 的整数');
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      const result = await window.shadowedge.api['profile:clone']({
        profileId: profile.id,
        count,
        name: name.trim() || undefined,
      });
      useStore.getState().toast(
        'info',
        result.profiles.length === 1
          ? `已克隆窗口「${result.profiles[0]!.name}」`
          : `已克隆 ${result.profiles.length} 个窗口`,
      );
      onCloned(result.profiles);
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
        aria-label="克隆窗口"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="bit-mini-dialog-header">
          <h3>克隆窗口</h3>
          <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}>✕</button>
        </div>
        <p className="bit-mini-dialog-desc">
          将复制「{profile.name}」的分组、标签、代理线路、平台策略与启动页，并为每个新窗口自动生成独立指纹（不复制登录态与 Cookie，避免关联）。
        </p>
        <label className="bit-field">
          <span>新窗口名称{count > 1 ? '前缀' : ''}</span>
          <input
            aria-label="克隆窗口名称"
            value={name}
            maxLength={100}
            onChange={(event) => setName(event.target.value)}
            placeholder={`${profile.name}-副本`}
          />
        </label>
        <label className="bit-field">
          <span>克隆数量（1–20）</span>
          <input
            aria-label="克隆数量"
            type="number"
            min={1}
            max={20}
            step={1}
            value={count}
            onChange={(event) => setCount(event.target.valueAsNumber)}
          />
        </label>
        <div className="bit-mini-dialog-footer">
          <button type="button" className="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? '克隆中…' : '确认克隆'}
          </button>
        </div>
      </form>
    </div>
  );
}
