import { useState } from 'react';
import type { CloudAccount, Uuid } from '@shadowedge/core';
import { cloudApi, useConsoleStore } from '../store.js';

const COOKIE_STORAGE_PREFIX = 'juejie:profile-cookies:';
const MULTI_OPEN_PREFIX = 'juejie:profile-multi-open:';

export function loadStoredCookieDraft(profileId: Uuid): string {
  try {
    return window.localStorage.getItem(`${COOKIE_STORAGE_PREFIX}${profileId}`) ?? '';
  } catch {
    return '';
  }
}

export function saveStoredCookieDraft(profileId: Uuid, json: string): void {
  try {
    if (json.trim()) window.localStorage.setItem(`${COOKIE_STORAGE_PREFIX}${profileId}`, json.trim());
    else window.localStorage.removeItem(`${COOKIE_STORAGE_PREFIX}${profileId}`);
  } catch {
    // ignore storage errors
  }
}

export function loadAllowMultiOpen(profileId: Uuid): boolean {
  try {
    const val = window.localStorage.getItem(`${MULTI_OPEN_PREFIX}${profileId}`);
    return val === null ? true : val !== 'false';
  } catch {
    return true;
  }
}

export function saveAllowMultiOpen(profileId: Uuid, allow: boolean): void {
  try {
    window.localStorage.setItem(`${MULTI_OPEN_PREFIX}${profileId}`, allow ? 'true' : 'false');
  } catch {
    // ignore
  }
}

export function extractTotpSecret(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const secret = parsed.searchParams.get('secret');
      if (secret) return secret.replace(/[\s-]+/g, '').toUpperCase();
    } catch {
      // fall through
    }
  }
  return trimmed.replace(/[\s-]+/g, '').toUpperCase();
}

export function resolveAccountOrigin(startupUrls: string[], platformTag?: string): string {
  for (const raw of startupUrls) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
        return parsed.origin;
      }
    } catch {
      continue;
    }
  }
  const cleanTag = platformTag?.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (cleanTag) return `https://${cleanTag}.platform.local`;
  return 'https://account.juejie.local';
}

export async function saveWebProfileAccount(params: {
  profileId: Uuid;
  profileName: string;
  platformTag?: string;
  startupUrls: string[];
  existing?: CloudAccount;
  username: string;
  password: string;
  totpSecret: string;
}): Promise<boolean> {
  const username = params.username.trim();
  const password = params.password;
  const totpSecret = extractTotpSecret(params.totpSecret);
  if (!username && !password && !totpSecret) return false;
  if (!username) throw new Error('填写登录密码或 2FA 秘钥时，请同时填写平台用户名');
  if (!params.existing && !password) throw new Error('首次保存平台登录账号时，请填写登录密码');

  const origin = params.existing?.origin ?? resolveAccountOrigin(params.startupUrls, params.platformTag);
  await cloudApi.upsertAccount({
    id: params.existing?.id,
    profileId: params.profileId,
    label: params.existing?.label ?? `${params.profileName} 平台账号`,
    kind: params.existing?.kind ?? 'ecommerce',
    tags: params.existing?.tags ?? [],
    origin,
    username,
    usernameSelector: params.existing?.usernameSelector ?? 'input[type="email"], input[name*="user"], input[name*="login"]',
    passwordSelector: params.existing?.passwordSelector ?? 'input[type="password"]',
    submitSelector: params.existing?.submitSelector,
    ...(password ? { password } : {}),
    ...(totpSecret
      ? {
          totp: {
            selector: params.existing?.totp?.selector ?? 'input[autocomplete="one-time-code"], input[name*="otp"], input[name*="code"]',
            digits: params.existing?.totp?.digits ?? 6,
            period: 30,
          },
          totpSecret,
        }
      : params.existing?.totp
        ? { totp: params.existing.totp }
        : {}),
  });
  return true;
}

export function WebStartupUrlsEditor({
  urls,
  onChange,
  disabled = false,
}: {
  urls: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const pushToast = useConsoleStore((s) => s.pushToast);
  const [draft, setDraft] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);

  const addUrls = () => {
    const lines = draft.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;
    const valid: string[] = [];
    let invalidCount = 0;
    for (const line of lines) {
      try {
        const parsed = new URL(line);
        if (['http:', 'https:'].includes(parsed.protocol)) valid.push(parsed.toString());
        else invalidCount += 1;
      } catch {
        invalidCount += 1;
      }
    }
    if (invalidCount > 0) pushToast('warn', `有 ${invalidCount} 条网址格式无效，请以 http:// 或 https:// 开头`);
    if (valid.length === 0) return;

    if (editingIndex !== null && valid.length === 1) {
      const next = [...urls];
      next[editingIndex] = valid[0]!;
      onChange([...new Set(next)].slice(0, 20));
      setEditingIndex(null);
      setDraft('');
      return;
    }
    onChange([...new Set([...urls, ...valid])].slice(0, 20));
    setEditingIndex(null);
    setDraft('');
  };

  return (
    <div className="web-urls-editor">
      <div className="web-urls-input-row">
        <textarea
          aria-label="打开指定网址输入"
          className="input-field web-urls-textarea"
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={'1. 网址前请加 http:// 或 https://\n2. 输入框支持多行网址，每行一条\n3. 输入后点击右侧「+」按钮添加'}
        />
        <button
          type="button"
          className="web-urls-add-btn"
          aria-label={editingIndex !== null ? '更新网址' : '添加网址'}
          disabled={disabled || !draft.trim()}
          onClick={addUrls}
        >
          {editingIndex !== null ? '✓' : '+'}
        </button>
      </div>
      {urls.length > 0 && (
        <div className="web-urls-chips">
          {urls.map((url, idx) => (
            <span key={`${url}-${idx}`} className={`web-url-chip${editingIndex === idx ? ' editing' : ''}`} title={url}>
              <span className="web-url-chip-text">{url}</span>
              <button
                type="button"
                className="web-url-chip-btn"
                title="编辑"
                disabled={disabled}
                onClick={() => { setEditingIndex(idx); setDraft(url); }}
              >
                ✎
              </button>
              <button
                type="button"
                className="web-url-chip-btn"
                title="移除"
                disabled={disabled}
                onClick={() => {
                  onChange(urls.filter((_, i) => i !== idx));
                  if (editingIndex === idx) { setEditingIndex(null); setDraft(''); }
                }}
              >
                ✕
              </button>
            </span>
          ))}
          <button
            type="button"
            className="web-urls-clear-btn"
            disabled={disabled}
            onClick={() => { onChange([]); setEditingIndex(null); }}
          >
            🗑 清空
          </button>
        </div>
      )}
    </div>
  );
}

export function WebCookieSection({
  value,
  onChange,
  disabled = false,
  profileName = 'profile',
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  profileName?: string;
}) {
  const pushToast = useConsoleStore((s) => s.pushToast);
  const [appending, setAppending] = useState(false);
  const [extraDraft, setExtraDraft] = useState('');

  const pasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) { pushToast('warn', '剪贴板为空'); return; }
      onChange(text);
      pushToast('ok', '已从剪贴板粘贴 Cookie');
    } catch {
      pushToast('warn', '无法读取剪贴板，请使用快捷键粘贴（⌘V / Ctrl+V）');
    }
  };

  const backupCookies = () => {
    if (!value.trim()) { pushToast('warn', '当前没有可备份的 Cookie'); return; }
    const blob = new Blob([value], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cookies-${profileName.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    pushToast('ok', '已导出 Cookie 备份文件');
  };

  const appendExtra = () => {
    if (!extraDraft.trim()) return;
    try {
      const parseArr = (raw: string): Array<Record<string, unknown>> => {
        if (!raw.trim()) return [];
        const p: unknown = JSON.parse(raw);
        if (!Array.isArray(p)) throw new Error('Cookie 必须是 JSON 数组格式');
        return p.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      };
      const mergedMap = new Map<string, Record<string, unknown>>();
      for (const item of [...parseArr(value), ...parseArr(extraDraft)]) {
        mergedMap.set(`${String(item.domain ?? '')}::${String(item.path ?? '/')}::${String(item.name ?? '')}`, item);
      }
      onChange(JSON.stringify([...mergedMap.values()], null, 2));
      setExtraDraft('');
      setAppending(false);
      pushToast('ok', '已追加合并其他 Cookie');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Cookie JSON 格式无效');
    }
  };

  return (
    <div className="web-cookie-box">
      <div className="web-cookie-toolbar">
        <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink-2)' }}>Cookie</span>
        <div style={{ display: 'flex', gap: 10 }}>
          <button type="button" className="web-link-btn" disabled={disabled} onClick={() => void pasteClipboard()}>粘贴</button>
          <button type="button" className="web-link-btn" disabled={disabled || !value.trim()} onClick={backupCookies}>备份</button>
          <button type="button" className="web-link-btn danger" disabled={disabled || !value.trim()} onClick={() => onChange('')}>清空</button>
        </div>
      </div>
      <div style={{ position: 'relative' }}>
        <textarea
          aria-label="窗口 Cookie JSON"
          className="input-field mono web-cookie-textarea"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          placeholder='[{"name":"JSESSIONID","value":"...","domain":".example.com","path":"/","httpOnly":true,"secure":true}]'
        />
        {value.trim() && !disabled && (
          <button type="button" className="web-inline-clear" title="清空" onClick={() => onChange('')}>✕</button>
        )}
      </div>
      {!appending ? (
        <button type="button" className="btn btn-sm" style={{ alignSelf: 'flex-start' }} disabled={disabled} onClick={() => setAppending(true)}>
          ＋ 添加其他Cookie
        </button>
      ) : (
        <div className="web-append-cookie">
          <textarea
            className="input-field mono web-cookie-textarea compact"
            value={extraDraft}
            onChange={(e) => setExtraDraft(e.target.value)}
            placeholder="粘贴要追加合并的 Cookie JSON 数组…"
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => { setAppending(false); setExtraDraft(''); }}>取消</button>
            <button type="button" className="btn btn-sm btn-cta" disabled={!extraDraft.trim()} onClick={appendExtra}>确认追加</button>
          </div>
        </div>
      )}
    </div>
  );
}
