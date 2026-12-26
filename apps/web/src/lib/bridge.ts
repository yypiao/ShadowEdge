import { ShadowEdgeError } from '@shadowedge/core/errors';
import type {
  JueJieBridge,
  LocalBridgeCapabilities,
  LocalBridgeFeature,
} from '@shadowedge/core/local-bridge';
import { BRAND } from './brand.js';

/**
 * 传输无关的本地引擎适配器。
 * 当网页运行在官方客户端壳内时自动对接 window.juejieBridge；
 * 在普通浏览器直接打开时优雅降级为纯云端管理模式。
 */
export function getLocalBridge(): JueJieBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  if (window.juejieBridge) return window.juejieBridge;
  // 当以同源 iframe 嵌入在统一工作台（https://b.lankun.xyz/browser/*）且宿主为桌面端壳时，
  // 自动复用顶层窗口注入的 window.parent.juejieBridge。
  try {
    if (window.parent && window.parent !== window && window.parent.juejieBridge) {
      return window.parent.juejieBridge;
    }
  } catch {
    // 跨域宿主时忽略，优雅降级为纯网页模式
  }
  return undefined;
}

export function requireLocalBridge(): JueJieBridge {
  const bridge = getLocalBridge();
  if (!bridge) {
    throw new ShadowEdgeError(
      'E_BRIDGE_UNAVAILABLE',
      `当前在普通浏览器模式运行，无法执行本地内核操作；请在${BRAND.browserNameZh}内打开控制台`,
    );
  }
  return bridge;
}

export function hasBridgeFeature(
  capabilities: LocalBridgeCapabilities | undefined,
  feature: LocalBridgeFeature,
): boolean {
  return Boolean(capabilities?.features.includes(feature));
}

/** 从浏览器 URL 查询参数或本地存储解析云端 API 根地址。 */
export function resolveDefaultApiBaseUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:18787';
  const queryUrl = new URLSearchParams(window.location.search).get('apiBaseUrl');
  if (queryUrl) {
    const trimmed = queryUrl.trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(trimmed)) {
      localStorage.setItem('juejie_api_base_url', trimmed);
      return trimmed;
    }
    if (trimmed.startsWith('/')) {
      const abs = `${window.location.origin}${trimmed}`;
      localStorage.setItem('juejie_api_base_url', abs);
      return abs;
    }
  }
  const saved = localStorage.getItem('juejie_api_base_url');
  if (saved && /^https?:\/\//i.test(saved)) return saved.replace(/\/+$/, '');
  const envBase = import.meta.env.VITE_API_BASE_URL;
  if (typeof envBase === 'string' && envBase.trim()) return envBase.trim().replace(/\/+$/, '');
  const host = window.location.hostname || '127.0.0.1';
  return `${window.location.protocol}//${host}:18787`;
}
