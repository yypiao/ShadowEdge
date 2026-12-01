import type { BrowserContext, Page } from 'patchright';
import type { BrowserStorageState } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { BrowserKernel } from '@shadowedge/kernel';

const MAX_OPFS_FILES = 2000;
const MAX_OPFS_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_OPFS_ENTRIES = 4000;

export function isRestorableTabUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && value.length <= 2048;
  } catch {
    return false;
  }
}

export function collectOpenTabs(context: BrowserContext): string[] {
  return context.pages().map((page) => page.url()).filter(isRestorableTabUrl).slice(0, 1000);
}

/** 有上次会话时恢复用户实际标签页；旧快照仍沿用环境预设启动页。 */
export function resolveStartupUrls(
  ipCheckUrl: string,
  configuredUrls: string[],
  state: BrowserStorageState | undefined,
): string[] {
  const saved = state?.openTabs?.filter(isRestorableTabUrl);
  const pages = saved ?? configuredUrls;
  return [ipCheckUrl, ...pages.filter((url) => url !== ipCheckUrl)];
}

export async function captureStorageState(context: BrowserContext): Promise<BrowserStorageState> {
  const state = await context.storageState({ indexedDB: true, opfs: true });
  const sessionSnapshots: NonNullable<BrowserStorageState['sessionStorage']> = [];
  for (const page of context.pages()) {
    if (!/^https?:$/.test(new URL(page.url(), 'about:blank').protocol)) continue;
    sessionSnapshots.push(await page.evaluate(() => ({
      url: location.href,
      origin: location.origin,
      items: Array.from({ length: sessionStorage.length }, (_, index) => {
        const name = sessionStorage.key(index)!;
        return { name, value: sessionStorage.getItem(name)! };
      }),
    })));
  }
  if (!withinOpfsBudget(state)) {
    throw new ShadowEdgeError(
      'E_STORAGE_STATE_FAILED',
      `OPFS 超过安全上限（${MAX_OPFS_FILES} 个文件 / ${MAX_OPFS_TOTAL_BYTES / 1024 / 1024}MB）`,
    );
  }
  return { ...state, sessionStorage: sessionSnapshots, openTabs: collectOpenTabs(context) };
}

/** 限制必须跨 origin 汇总，否则拆到多个站点即可绕过备份内存与磁盘预算。 */
export function withinOpfsBudget(state: Pick<BrowserStorageState, 'origins'>): boolean {
  let entries = 0;
  let files = 0;
  let totalBytes = 0;
  for (const origin of state.origins) {
    entries += origin.opfs?.length ?? 0;
    if (entries > MAX_OPFS_ENTRIES) return false;
    for (const entry of origin.opfs ?? []) {
      if (entry.type !== 'file') continue;
      files += 1;
      totalBytes += Buffer.from(entry.base64, 'base64').length;
      if (files > MAX_OPFS_FILES || totalBytes > MAX_OPFS_TOTAL_BYTES) return false;
    }
  }
  return true;
}

export async function restoreSessionStorage(
  context: BrowserContext,
  state: BrowserStorageState,
): Promise<void> {
  const snapshots = [...(state.sessionStorage ?? [])];
  const used = new Set<number>();
  for (const page of context.pages()) {
    const url = page.url();
    if (!/^https?:/.test(url)) continue;
    const origin = new URL(url).origin;
    let index = snapshots.findIndex((snapshot, candidate) =>
      !used.has(candidate) && snapshot.url === url);
    if (index < 0) index = snapshots.findIndex((snapshot, candidate) =>
      !used.has(candidate) && snapshot.origin === origin);
    if (index < 0) continue;
    used.add(index);
    const snapshot = snapshots[index]!;
    await page.evaluate((items) => {
      sessionStorage.clear();
      for (const item of items) sessionStorage.setItem(item.name, item.value);
    }, snapshot.items);
  }
}

export function countIndexedDatabases(state: BrowserStorageState): number {
  return state.origins.reduce((count, origin) => count + (origin.indexedDB?.length ?? 0), 0);
}

export function countOpfsFiles(state: BrowserStorageState): number {
  return state.origins.reduce((count, origin) => count +
    (origin.opfs?.filter((entry) => entry.type === 'file').length ?? 0), 0);
}

/** 有遗留目录时优先恢复崩溃前较新的 Chromium 状态，不能用旧快照覆盖它。 */
interface PersistentPageContext {
  pages(): readonly unknown[];
  newPage(): Promise<unknown>;
}

export async function ensureContextHasPage(context: PersistentPageContext): Promise<void> {
  // setStorageState/storageState 会创建并关闭临时页；若它是唯一页面，Chromium 会连同浏览器一起退出。
  if (context.pages().length === 0) await context.newPage();
}

export async function restoreOrCheckpointState(
  kernel: BrowserKernel,
  profileId: string,
  hadExistingDirectory: boolean,
  pending: BrowserStorageState | undefined,
  save: (state: BrowserStorageState) => void,
): Promise<void> {
  const context = kernel.getAutomationContext(profileId);
  await ensureContextHasPage(context);
  if (pending && !hadExistingDirectory) {
    const persistent = { ...pending };
    delete persistent.sessionStorage;
    delete persistent.openTabs;
    delete persistent.history;
    await context.setStorageState(persistent);
  } else if (pending) {
    // 会话 Cookie 及尚未刷盘的持久 Cookie 可能不在目录；同名同域路径以目录为准。
    const current = await context.cookies();
    const missing = pending.cookies.filter((cookie) => !current.some((item) =>
      item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path));
    if (missing.length > 0) await context.addCookies(missing);
  }
  // 新建环境也保存空基线；异常退出后可明确区分“有快照”与“从未初始化”。
  const current = await captureStorageState(context);
  // 启动检查点发生在恢复标签页之前，不能把待恢复的标签页和历史从快照中抹掉。
  save({
    ...current,
    ...(pending?.openTabs ? { openTabs: pending.openTabs } : {}),
    ...(pending?.history ? { history: pending.history } : {}),
  });
}

/**
 * 直接关闭浏览器窗口时没有机会执行显式 close 快照，因此在标签页变化后增量保存地址。
 * 防抖任务在 context 关闭时取消，避免窗口销毁过程把最后会话误保存成空列表。
 */
export function trackOpenTabs(
  context: BrowserContext,
  save: (openTabs: string[]) => void,
): () => void {
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  const persist = (): void => {
    if (!disposed) save(collectOpenTabs(context));
  };
  const schedule = (): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      persist();
    }, 200);
  };
  const listeners = new Map<Page, () => void>();
  const watch = (page: Page): void => {
    if (disposed || listeners.has(page)) return;
    const changed = (): void => schedule();
    listeners.set(page, changed);
    page.on('framenavigated', changed);
    page.on('close', changed);
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    context.off('page', watch);
    context.off('close', dispose);
    for (const [page, changed] of listeners) {
      page.off('framenavigated', changed);
      page.off('close', changed);
    }
    listeners.clear();
  };
  context.on('page', watch);
  context.on('close', dispose);
  for (const page of context.pages()) watch(page);
  persist();
  return dispose;
}

interface SessionCookiePage {
  on(event: 'framenavigated', listener: () => void): void;
  off(event: 'framenavigated', listener: () => void): void;
}

interface SessionCookieContext<P extends SessionCookiePage> {
  pages(): P[];
  cookies(): Promise<BrowserStorageState['cookies']>;
  on(event: 'page', listener: (page: P) => void): void;
  on(event: 'close', listener: () => void): void;
  off(event: 'page', listener: (page: P) => void): void;
  off(event: 'close', listener: () => void): void;
}

/** 会话 Cookie 不一定写入磁盘；导航后与低频检查点可避免直接关窗丢失刚完成的登录。 */
export function trackSessionCookies<P extends SessionCookiePage>(
  context: SessionCookieContext<P>,
  save: (cookies: BrowserStorageState['cookies']) => void,
): () => void {
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  let captureVersion = 0;
  const persist = async (): Promise<void> => {
    if (disposed) return;
    const version = ++captureVersion;
    try {
      const cookies = await context.cookies();
      // 较慢的旧快照不能覆盖更新后的登录状态。
      if (!disposed && version === captureVersion) save(cookies);
    } catch {
      // 窗口销毁时 CDP 会立即断开；正常退出仍由完整关闭快照兜底。
    }
  };
  const schedule = (): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void persist();
    }, 250);
  };
  const listeners = new Map<P, () => void>();
  const watch = (page: P): void => {
    if (disposed || listeners.has(page)) return;
    const changed = (): void => schedule();
    listeners.set(page, changed);
    page.on('framenavigated', changed);
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    captureVersion += 1;
    if (timer) clearTimeout(timer);
    timer = undefined;
    clearInterval(interval);
    context.off('page', watch);
    context.off('close', dispose);
    for (const [page, changed] of listeners) page.off('framenavigated', changed);
    listeners.clear();
  };
  const interval = setInterval(schedule, 30000);
  interval.unref();
  context.on('page', watch);
  context.on('close', dispose);
  for (const page of context.pages()) watch(page);
  void persist();
  return dispose;
}

interface StartupNavigationPage {
  url(): string;
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
}

interface StartupNavigationContext<P extends StartupNavigationPage> {
  pages(): P[];
  newPage(): Promise<P>;
}

export async function openStartupPages<P extends StartupNavigationPage>(
  context: StartupNavigationContext<P>,
  urls: string[],
  options: {
    forceInitialNavigation?: boolean;
    timeoutMs?: number;
    beforeNavigate?: (page: P, url: string, index: number) => Promise<void>;
  } = {},
): Promise<Array<{ url: string; error: string }>> {
  if (urls.length === 0) return [];
  const initial = context.pages()[0];
  const pending: Array<{ page: P; url: string }> = [];
  // 先按会话顺序创建标签页，再并行导航；慢站点不能阻塞后续标签页和启动状态。
  for (const [index, url] of urls.entries()) {
    const reuseInitial = initial && (options.forceInitialNavigation || initial.url() === 'about:blank');
    const page = index === 0 && reuseInitial ? initial : await context.newPage();
    // 路由必须在首个请求前确定；导航完成后再切换会泄露一次本机出口。
    await options.beforeNavigate?.(page, url, index);
    pending.push({ page, url });
  }
  const failures = await Promise.all(pending.map(async ({ page, url }) => {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs ?? 30000 });
      return undefined;
    } catch (error) {
      return { url, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return failures.filter((failure) => failure !== undefined);
}

export function storageStateFailure(message: string, cause: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_STORAGE_STATE_FAILED', message, { retryable: true, cause });
}
