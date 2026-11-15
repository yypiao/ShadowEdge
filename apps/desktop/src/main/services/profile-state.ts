import type { BrowserContext, Page } from 'patchright';
import type { BrowserStorageState } from '@shadowedge/core';
import { ShadowEdgeError } from '@shadowedge/core';
import type { BrowserKernel } from '@shadowedge/kernel';

const MAX_OPFS_FILES = 2000;
const MAX_OPFS_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_OPFS_ENTRIES = 4000;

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
  return { ...state, sessionStorage: sessionSnapshots };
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
export async function restoreOrCheckpointState(
  kernel: BrowserKernel,
  profileId: string,
  hadExistingDirectory: boolean,
  pending: BrowserStorageState | undefined,
  save: (state: BrowserStorageState) => void,
): Promise<void> {
  const context = kernel.getAutomationContext(profileId);
  if (pending && !hadExistingDirectory) {
    const persistent = { ...pending };
    delete persistent.sessionStorage;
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
  // 历史文件由主进程在关闭后单独读取；启动检查点不能把它从加密快照中抹掉。
  save(pending?.history ? { ...current, history: pending.history } : current);
}

export async function openStartupPages(
  context: BrowserContext,
  urls: string[],
  options: {
    forceInitialNavigation?: boolean;
    beforeNavigate?: (page: Page, url: string, index: number) => Promise<void>;
  } = {},
): Promise<Array<{ url: string; error: string }>> {
  const failures: Array<{ url: string; error: string }> = [];
  if (urls.length === 0) return failures;
  const initial = context.pages()[0];
  for (const [index, url] of urls.entries()) {
    const reuseInitial = initial && (options.forceInitialNavigation || initial.url() === 'about:blank');
    const page = index === 0 && reuseInitial ? initial : await context.newPage();
    // 路由必须在首个请求前确定；导航完成后再切换会泄露一次本机出口。
    await options.beforeNavigate?.(page, url, index);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (error) {
      failures.push({ url, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return failures;
}

export function storageStateFailure(message: string, cause: unknown): ShadowEdgeError {
  return new ShadowEdgeError('E_STORAGE_STATE_FAILED', message, { retryable: true, cause });
}
