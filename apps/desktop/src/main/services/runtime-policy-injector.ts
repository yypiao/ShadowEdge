import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserStorageState, DomBlockRule, TeamBookmark } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';

export interface RuntimeSecurityPolicy {
  disableDevTools: boolean;
  urlBlocklist: string[];
  urlAllowlist: string[];
  domBlockRules: DomBlockRule[];
}

const GUARD_DIR_NAME = '.shadowedge-security-guard';
const TEAM_BOOKMARK_FOLDER_NAME = '团队共享书签';
const MAX_IMPORT_COOKIES = 5000;

/**
 * Generates a self-contained Manifest V3 security guard extension inside the
 * profile directory and updates Chromium Default/Preferences when DevTools is disabled.
 * Returns the extension directory path to pass via `--load-extension`, or undefined if inactive.
 */
export function prepareSecurityGuardExtension(
  userDataDir: string,
  policy: RuntimeSecurityPolicy,
): string | undefined {
  const active =
    policy.disableDevTools ||
    policy.urlBlocklist.length > 0 ||
    policy.urlAllowlist.length > 0 ||
    policy.domBlockRules.length > 0;
  if (!active) return undefined;

  if (policy.disableDevTools) {
    patchDevToolsPreference(userDataDir, true);
  }

  const extDir = join(userDataDir, GUARD_DIR_NAME);
  mkdirSync(extDir, { recursive: true });

  const manifest = {
    manifest_version: 3,
    name: 'ShadowEdge Security Guard',
    version: '1.0.0',
    description: 'Enforces workspace URL, DevTools, and DOM element policies.',
    content_scripts: [
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['guard.js'],
        run_at: 'document_start',
        all_frames: true,
      },
    ],
  };

  const guardScript = `(() => {
  const POLICY = ${JSON.stringify(policy)};
  const href = String(window.location.href || '').toLowerCase();

  const matchesBlock = (POLICY.urlBlocklist || []).some((p) => {
    const s = String(p || '').trim().toLowerCase();
    return s && href.includes(s);
  });
  const allowList = (POLICY.urlAllowlist || []).map((p) => String(p || '').trim().toLowerCase()).filter(Boolean);
  const failsAllow = allowList.length > 0 && !allowList.some((p) => href.includes(p));

  if (matchesBlock || failsAllow) {
    try { window.stop(); } catch {}
    document.documentElement.innerHTML =
      '<head><meta charset="utf-8"><title>访问受限</title></head>' +
      '<body style="font-family:sans-serif;display:grid;place-items:center;height:100vh;background:#0f172a;color:#f8fafc;">' +
      '<div style="max-width:460px;padding:24px;border:1px solid #334155;border-radius:12px;background:#1e293b;">' +
      '<h2 style="margin:0 0 8px;">该页面已被团队安全策略拦截</h2>' +
      '<p style="margin:0;color:#94a3b8;font-size:14px;">如需访问此页面，请联系团队管理员调整 URL 访问策略。</p>' +
      '</div></body>';
    return;
  }

  if (POLICY.disableDevTools) {
    window.addEventListener('keydown', (e) => {
      const k = (e.key || '').toLowerCase();
      if (
        k === 'f12' ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && (k === 'i' || k === 'j' || k === 'c')) ||
        (e.metaKey && e.altKey && (k === 'i' || k === 'j' || k === 'c'))
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    window.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    }, true);
  }

  const domRules = POLICY.domBlockRules || [];
  if (domRules.length > 0) {
    const host = String(window.location.hostname || '').toLowerCase();
    const applyDomRules = () => {
      for (const rule of domRules) {
        const glob = String(rule.hostGlob || '').trim().toLowerCase();
        if (glob && glob !== '*' && !host.includes(glob.replace(/^\\*\\./, ''))) continue;
        if (!rule.selector) continue;
        try {
          const nodes = document.querySelectorAll(rule.selector);
          for (const el of nodes) {
            if (rule.action === 'disable') {
              el.setAttribute('disabled', 'true');
              el.style.pointerEvents = 'none';
              el.style.opacity = '0.4';
            } else {
              el.style.setProperty('display', 'none', 'important');
            }
          }
        } catch {}
      }
    };
    document.addEventListener('DOMContentLoaded', applyDomRules);
    const observer = new MutationObserver(applyDomRules);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();`;

  writeFileSync(join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  writeFileSync(join(extDir, 'guard.js'), guardScript, 'utf8');
  return extDir;
}

function patchDevToolsPreference(userDataDir: string, disabled: boolean): void {
  const defaultDir = join(userDataDir, 'Default');
  mkdirSync(defaultDir, { recursive: true });
  const prefPath = join(defaultDir, 'Preferences');
  let prefs: Record<string, unknown> = {};
  if (existsSync(prefPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(prefPath, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null) {
        prefs = parsed as Record<string, unknown>;
      }
    } catch {
      prefs = {};
    }
  }
  const existingDevtools =
    typeof prefs.devtools === 'object' && prefs.devtools !== null
      ? (prefs.devtools as Record<string, unknown>)
      : {};
  prefs.devtools = { ...existingDevtools, disabled };
  writeFileSync(prefPath, JSON.stringify(prefs), 'utf8');
}

interface ChromeBookmarkNode {
  id: string;
  name: string;
  type: 'folder' | 'url';
  url?: string;
  children?: ChromeBookmarkNode[];
}

/**
 * Merges team bookmarks into a dedicated folder under Chromium's bookmark bar
 * without removing or modifying existing personal bookmarks.
 */
export function injectTeamBookmarks(userDataDir: string, bookmarks: TeamBookmark[]): void {
  if (bookmarks.length === 0) return;
  const defaultDir = join(userDataDir, 'Default');
  mkdirSync(defaultDir, { recursive: true });
  const bmPath = join(defaultDir, 'Bookmarks');

  let doc: {
    version: number;
    roots: {
      bookmark_bar: ChromeBookmarkNode;
      other: ChromeBookmarkNode;
      synced: ChromeBookmarkNode;
    };
  } = {
    version: 1,
    roots: {
      bookmark_bar: { id: '1', name: 'Bookmarks bar', type: 'folder', children: [] },
      other: { id: '2', name: 'Other bookmarks', type: 'folder', children: [] },
      synced: { id: '3', name: 'Mobile bookmarks', type: 'folder', children: [] },
    },
  };

  if (existsSync(bmPath)) {
    try {
      const parsed = JSON.parse(readFileSync(bmPath, 'utf8')) as typeof doc;
      if (parsed?.roots?.bookmark_bar) {
        doc = parsed;
      }
    } catch {
      // Keep default structure if corrupt
    }
  }

  const barChildren = doc.roots.bookmark_bar.children ?? [];
  const filtered = barChildren.filter((c) => c.name !== TEAM_BOOKMARK_FOLDER_NAME);
  const teamFolder: ChromeBookmarkNode = {
    id: '900001',
    name: TEAM_BOOKMARK_FOLDER_NAME,
    type: 'folder',
    children: bookmarks.map((b, idx) => ({
      id: String(900100 + idx),
      name: b.title,
      type: 'url',
      url: b.url,
    })),
  };
  doc.roots.bookmark_bar.children = [teamFolder, ...filtered];
  writeFileSync(bmPath, JSON.stringify(doc, null, 2), 'utf8');
}

type StoredCookie = BrowserStorageState['cookies'][number];

function normalizeSameSite(raw: unknown): StoredCookie['sameSite'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'none' || s === 'no_restriction') return 'None';
  return 'Lax';
}

/**
 * Parses standard JSON cookie arrays exported from ZiNiao, Feikua, EditThisCookie,
 * Cookie-Editor, or Playwright into ShadowEdge BrowserStorageState cookies.
 */
export function normalizeImportedCookies(rawJson: string): { cookies: StoredCookie[]; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new ShadowEdgeError('E_INVALID_INPUT', 'Cookie JSON 格式无效，请检查后重试', { cause: err });
  }
  const items = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as Record<string, unknown>).cookies)
      ? ((parsed as Record<string, unknown>).cookies as unknown[])
      : null;
  if (!items) {
    throw new ShadowEdgeError('E_INVALID_INPUT', 'Cookie JSON 必须为数组或包含 cookies 数组的对象');
  }
  if (items.length > MAX_IMPORT_COOKIES) {
    throw new ShadowEdgeError('E_INVALID_INPUT', `单次最多导入 ${MAX_IMPORT_COOKIES} 条 Cookie`);
  }

  const cookies: StoredCookie[] = [];
  let skipped = 0;
  for (const entry of items) {
    if (typeof entry !== 'object' || entry === null) {
      skipped++;
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const value = typeof obj.value === 'string' ? obj.value : '';
    const domain = typeof obj.domain === 'string' ? obj.domain.trim() : '';
    if (!name || !domain) {
      skipped++;
      continue;
    }
    const path = typeof obj.path === 'string' && obj.path.trim() ? obj.path.trim() : '/';
    const rawExp = typeof obj.expires === 'number'
      ? obj.expires
      : typeof obj.expirationDate === 'number'
        ? obj.expirationDate
        : -1;
    const sameSite = normalizeSameSite(obj.sameSite);
    const secure = Boolean(obj.secure) || sameSite === 'None';
    cookies.push({
      name,
      value,
      domain,
      path,
      expires: Number.isFinite(rawExp) ? rawExp : -1,
      httpOnly: Boolean(obj.httpOnly),
      secure,
      sameSite,
    });
  }
  return { cookies, skipped };
}

export function mergeStorageCookies(
  existing: BrowserStorageState | undefined,
  incoming: StoredCookie[],
): BrowserStorageState {
  const map = new Map<string, StoredCookie>();
  for (const c of existing?.cookies ?? []) {
    map.set(`${c.domain}|${c.path}|${c.name}`, c);
  }
  for (const c of incoming) {
    map.set(`${c.domain}|${c.path}|${c.name}`, c);
  }
  return {
    cookies: Array.from(map.values()),
    origins: existing?.origins ?? [],
    sessionStorage: existing?.sessionStorage,
    openTabs: existing?.openTabs,
    history: existing?.history,
  };
}

/**
 * Redacts credentials, tokens, cookies, and proxy auth strings from raw log lines
 * before any user-initiated diagnostic upload leaves the device.
 */
export function redactDiagnosticText(raw: string, maxLines = 200): string {
  const lines = raw.split(/\r?\n/).slice(-maxLines);
  return lines
    .map((line) =>
      line
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@')
        .replace(/((?:password|passwd|secret|token|cookie|api[_-]?key)\s*[:=]\s*)([^\s,;}"']+)/gi, '$1[REDACTED]'),
    )
    .join('\n')
    .slice(-128 * 1024);
}
