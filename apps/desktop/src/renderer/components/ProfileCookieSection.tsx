import { useState } from 'react';
import { useStore } from '../store.js';
import { Icon } from './Icon.js';

interface Props {
  value: string;
  onChange: (next: string) => void;
  loading?: boolean;
  disabled?: boolean;
  profileName?: string;
}

function mergeCookieJsonStrings(currentJson: string, extraJson: string): string {
  const parseList = (raw: string): Array<Record<string, unknown>> => {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!list) throw new Error('Cookie 必须是 JSON 数组格式');
    return list.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  };

  const base = parseList(currentJson);
  const extra = parseList(extraJson);
  const map = new Map<string, Record<string, unknown>>();
  for (const item of [...base, ...extra]) {
    const key = `${String(item.domain ?? '')}::${String(item.path ?? '/')}::${String(item.name ?? '')}`;
    map.set(key, item);
  }
  return JSON.stringify([...map.values()], null, 2);
}

export function ProfileCookieSection({
  value,
  onChange,
  loading = false,
  disabled = false,
  profileName = 'profile',
}: Props) {
  const [appending, setAppending] = useState(false);
  const [extraDraft, setExtraDraft] = useState('');

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        useStore.getState().toast('warn', '剪贴板为空');
        return;
      }
      onChange(text);
      useStore.getState().toast('info', '已从剪贴板粘贴 Cookie');
    } catch {
      useStore.getState().toast('warn', '无法读取剪贴板，请使用快捷键粘贴（⌘V / Ctrl+V）');
    }
  };

  const backupCookies = () => {
    if (!value.trim()) {
      useStore.getState().toast('warn', '当前没有可备份的 Cookie 内容');
      return;
    }
    const blob = new Blob([value], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `cookies-${profileName.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    useStore.getState().toast('info', '已导出 Cookie 备份文件');
  };

  const appendCookies = () => {
    if (!extraDraft.trim()) return;
    try {
      const merged = mergeCookieJsonStrings(value, extraDraft);
      onChange(merged);
      setExtraDraft('');
      setAppending(false);
      useStore.getState().toast('info', '已追加其他 Cookie，保存窗口后生效');
    } catch (error) {
      useStore.getState().toast('error', error instanceof Error ? error.message : 'Cookie JSON 格式无效');
    }
  };

  return (
    <div className="bit-cookie-box">
      <div className="bit-cookie-toolbar">
        <span className="bit-cookie-label">Cookie</span>
        <div className="bit-cookie-actions">
          <button type="button" className="bit-link-btn" disabled={disabled || loading} onClick={() => void pasteFromClipboard()}>
            粘贴
          </button>
          <button type="button" className="bit-link-btn" disabled={disabled || loading || !value.trim()} onClick={backupCookies}>
            备份
          </button>
          <button
            type="button"
            className="bit-link-btn danger"
            disabled={disabled || loading || !value.trim()}
            onClick={() => onChange('')}
          >
            清空
          </button>
        </div>
      </div>

      <div className="bit-cookie-textarea-wrap">
        <textarea
          aria-label="窗口 Cookie JSON"
          className="bit-cookie-textarea"
          value={loading ? '正在加载 Cookie…' : value}
          disabled={disabled || loading}
          onChange={(event) => onChange(event.target.value)}
          placeholder='[{"name":"SESSION","value":"...","domain":".example.com","path":"/","httpOnly":true,"secure":true}]'
        />
        {value.trim() && !loading && !disabled && (
          <button
            type="button"
            className="bit-cookie-inline-clear"
            aria-label="清空 Cookie 输入框"
            title="清空"
            onClick={() => onChange('')}
          >
            ✕
          </button>
        )}
      </div>

      {!appending ? (
        <button
          type="button"
          className="button small bit-add-cookie-btn"
          disabled={disabled || loading}
          onClick={() => setAppending(true)}
        >
          <Icon name="plus" size={13} />
          <span>添加其他Cookie</span>
        </button>
      ) : (
        <div className="bit-append-cookie-panel">
          <textarea
            aria-label="追加其他 Cookie JSON"
            className="bit-cookie-textarea compact"
            value={extraDraft}
            disabled={disabled}
            onChange={(event) => setExtraDraft(event.target.value)}
            placeholder="粘贴要追加合并的 Cookie JSON 数组…"
          />
          <div className="bit-append-cookie-actions">
            <button type="button" className="button small" onClick={() => { setAppending(false); setExtraDraft(''); }}>
              取消
            </button>
            <button type="button" className="button small primary" disabled={!extraDraft.trim()} onClick={appendCookies}>
              确认追加
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
