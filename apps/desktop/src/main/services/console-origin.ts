import { DEFAULT_BRAND, ShadowEdgeError } from '@shadowedge/core';

export const DEFAULT_LOCAL_RENDERER_SCHEME = 'seapp';
/** 桌面端极薄外壳默认加载的统一云端首页（蓝鲲 AI + 指纹浏览器一体化工作台）。 */
export const DEFAULT_UNIFIED_CONSOLE_URL = 'https://b.lankun.xyz/';

/**
 * 解析并校验控制台加载目标。
 * - 优先使用 SHADOWEDGE_CONSOLE_URL 指定的远程控制台；
 * - 若显式设置了 SHADOWEDGE_USE_BUNDLED_UI=1 或本地 Vite 开发地址 ELECTRON_RENDERER_URL，则回退本地渲染层；
 * - 正式打包版（或开启 defaultRemote）默认直接加载统一云端首页 DEFAULT_UNIFIED_CONSOLE_URL；
 * - 未传 options 且无环境变量时保持回退内置渲染层，确保历史单测兼容。
 */
export function resolveConsoleLoadUrl(
  env: NodeJS.ProcessEnv,
  options?: { defaultRemote?: boolean },
): {
  mode: 'remote-web' | 'bundled-local';
  url: string;
  allowedOrigins: ReadonlySet<string>;
} {
  const allowed = new Set<string>([`${DEFAULT_LOCAL_RENDERER_SCHEME}://app`]);
  const devRenderer = env.ELECTRON_RENDERER_URL?.trim();
  if (devRenderer) {
    try {
      allowed.add(new URL(devRenderer).origin);
    } catch {
      // ignore invalid dev env
    }
  }

  const remoteRaw = env.SHADOWEDGE_CONSOLE_URL?.trim();
  if (remoteRaw) {
    const parsed = parseTrustedConsoleUrl(remoteRaw);
    allowed.add(parsed.origin);
    return {
      mode: 'remote-web',
      url: parsed.toString(),
      allowedOrigins: allowed,
    };
  }

  const forceBundled = env.SHADOWEDGE_USE_BUNDLED_UI?.trim() === '1';
  if (!forceBundled && !devRenderer && options?.defaultRemote) {
    const parsed = parseTrustedConsoleUrl(DEFAULT_UNIFIED_CONSOLE_URL);
    allowed.add(parsed.origin);
    return {
      mode: 'remote-web',
      url: parsed.toString(),
      allowedOrigins: allowed,
    };
  }

  return {
    mode: 'bundled-local',
    url: devRenderer || `${DEFAULT_LOCAL_RENDERER_SCHEME}://app/index.html`,
    allowedOrigins: allowed,
  };
}

export function parseTrustedConsoleUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ShadowEdgeError('E_BRIDGE_ORIGIN_DENIED', '远程控制台地址格式无效');
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new ShadowEdgeError(
      'E_BRIDGE_ORIGIN_DENIED',
      '远程控制台必须使用 HTTPS（仅本机开发允许 http://localhost 或 127.0.0.1）',
    );
  }
  return parsed;
}

export function isAllowedBridgeSenderUrl(
  senderUrl: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (!senderUrl) return false;
  try {
    const parsed = new URL(senderUrl);
    // WHATWG URL 对自定义协议（如 seapp://app）返回 'null'，需回退 protocol//host。
    const origin =
      parsed.origin && parsed.origin !== 'null'
        ? parsed.origin
        : `${parsed.protocol}//${parsed.host}`;
    return allowedOrigins.has(origin);
  } catch {
    return false;
  }
}

export function buildOfflineFallbackHtml(targetUrl: string, activeCount: number): string {
  const escapedUrl = targetUrl
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><title>${DEFAULT_BRAND.displayName} · 断网应急兜底</title>
<style>
  body { margin:0; height:100vh; display:grid; place-items:center; background:#06080d; color:#f1f5f9;
         font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
  .card { max-width:460px; padding:28px; border-radius:16px; background:#101622;
          border:1px solid rgba(56,189,248,0.22); box-shadow:0 16px 40px rgba(0,0,0,0.55); }
  .brand { display:flex; align-items:center; gap:10px; margin-bottom:16px; }
  .brand-name { font-weight:800; font-size:15px; }
  .brand-tag { font-size:11px; color:#38bdf8; letter-spacing:0.12em; }
  h1 { margin:0 0 8px; font-size:18px; }
  p { margin:0 0 14px; color:#94a3b8; font-size:13px; line-height:1.65; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; color:#38bdf8; }
  button { padding:9px 18px; border-radius:10px; border:0; cursor:pointer; font-weight:600;
           background:linear-gradient(135deg,#4f46e5,#0284c7); color:#fff; }
</style></head>
<body><div class="card">
  <div class="brand">
    <svg width="34" height="34" viewBox="0 0 64 64" fill="none"><path d="M32 6c2 4 6 3 7 1-1 4-4 6-6 7v3c5 1 11 6 11 13 0 5-3 8-5 10 4 3 8 7 8 13 0 8-7 11-15 11s-15-3-15-11c0-6 4-10 8-13-2-2-5-5-5-10 0-7 6-12 11-13v-3c-2-1-5-3-6-7 1 2 5 3 7-1z" fill="#174c60" stroke="#cd855d" stroke-width="2.8" stroke-linejoin="round"/><circle cx="32" cy="27" r="4.5" stroke="#a6e2e4" stroke-width="1.6"/><rect x="27" y="42" width="10" height="9" rx="2.5" stroke="#cd855d" stroke-width="1.8"/></svg>
    <div><div class="brand-name">${DEFAULT_BRAND.displayName}</div><div class="brand-tag">${DEFAULT_BRAND.consoleSubtitle}</div></div>
  </div>
  <h1>暂时无法连接云端控制台</h1>
  <p>目标地址：<span class="mono">${escapedUrl}</span></p>
  <p>本机当前有 <strong>${activeCount}</strong> 台隔离设备正在运行。网络波动不会关闭已运行的店铺窗口，请检查网络或系统代理后重试。</p>
  <button onclick="window.location.href='${escapedUrl}'">重新连接云端控制台</button>
</div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
