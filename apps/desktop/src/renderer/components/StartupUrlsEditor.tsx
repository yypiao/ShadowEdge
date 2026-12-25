import { useState } from 'react';
import { useStore } from '../store.js';
import { Icon } from './Icon.js';

interface Props {
  urls: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}

function normalizeUrlCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function StartupUrlsEditor({ urls, onChange, disabled = false }: Props) {
  const [draft, setDraft] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);

  const addUrlsFromDraft = () => {
    const lines = draft.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return;
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const line of lines) {
      const normalized = normalizeUrlCandidate(line);
      if (normalized) valid.push(normalized);
      else invalid.push(line);
    }
    if (invalid.length > 0) {
      useStore.getState().toast('warn', `有 ${invalid.length} 条网址格式无效，请以 http:// 或 https:// 开头`);
    }
    if (valid.length === 0) return;

    if (editingIndex !== null && valid.length === 1) {
      const next = [...urls];
      next[editingIndex] = valid[0]!;
      onChange([...new Set(next)].slice(0, 20));
      setEditingIndex(null);
      setDraft('');
      return;
    }

    const merged = [...new Set([...urls, ...valid])];
    if (merged.length > 20) {
      useStore.getState().toast('warn', '每个环境最多配置 20 个启动网址，已截取前 20 条');
    }
    onChange(merged.slice(0, 20));
    setEditingIndex(null);
    setDraft('');
  };

  const removeUrl = (index: number) => {
    onChange(urls.filter((_, idx) => idx !== index));
    if (editingIndex === index) {
      setEditingIndex(null);
      setDraft('');
    }
  };

  const startEdit = (index: number) => {
    setEditingIndex(index);
    setDraft(urls[index] ?? '');
  };

  return (
    <div className="bit-urls-editor">
      <div className="bit-urls-input-row">
        <textarea
          aria-label="打开指定网址输入"
          className="bit-urls-textarea"
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={'1. 网址前请加 http:// 或 https://\n2. 输入框中支持输入多行网址，每行填写一条网址\n3. 网址输入后，请点击右侧的「+」按钮'}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              addUrlsFromDraft();
            }
          }}
        />
        <button
          type="button"
          className="bit-urls-add-btn"
          aria-label={editingIndex !== null ? '更新网址' : '添加网址'}
          title={editingIndex !== null ? '更新选中的网址' : '添加到打开网址列表'}
          disabled={disabled || !draft.trim()}
          onClick={addUrlsFromDraft}
        >
          <Icon name={editingIndex !== null ? 'check' : 'plus'} size={15} />
        </button>
      </div>
      {urls.length > 0 && (
        <div className="bit-urls-chips" aria-label="已添加的启动网址">
          {urls.map((url, index) => (
            <span
              key={`${url}-${index}`}
              className={`bit-url-chip${editingIndex === index ? ' editing' : ''}`}
              title={url}
            >
              <span className="bit-url-chip-text">{url}</span>
              <button
                type="button"
                className="bit-url-chip-btn"
                aria-label={`编辑网址 ${url}`}
                title="编辑网址"
                disabled={disabled}
                onClick={() => startEdit(index)}
              >
                <Icon name="pencil" size={11} />
              </button>
              <button
                type="button"
                className="bit-url-chip-btn"
                aria-label={`移除网址 ${url}`}
                title="移除网址"
                disabled={disabled}
                onClick={() => removeUrl(index)}
              >
                ✕
              </button>
            </span>
          ))}
          <button
            type="button"
            className="bit-urls-clear-btn"
            disabled={disabled}
            onClick={() => {
              onChange([]);
              setEditingIndex(null);
            }}
          >
            <Icon name="trash" size={12} />
            <span>清空</span>
          </button>
        </div>
      )}
    </div>
  );
}
