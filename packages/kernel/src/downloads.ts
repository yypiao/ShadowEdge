import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrowserContext, CDPSession } from 'patchright';
import { ShadowEdgeError } from '@shadowedge/core';

export interface BrowserDownloadController {
  withArtifacts<T>(operation: () => Promise<T>): Promise<T>;
  openDownloadsPage(): Promise<void>;
  close(): Promise<void>;
}

function behaviorError(error: unknown): ShadowEdgeError {
  return new ShadowEdgeError(
    'E_KERNEL_LAUNCH_FAILED',
    '浏览器下载目录初始化失败，请重试启动环境',
    { retryable: true, cause: error },
  );
}

/**
 * 日常下载使用 Chromium 原生文件名和系统下载目录。Playwright 只有在
 * allowAndName 模式下才能通过 download.path() 取到 artifact，因此 RPA
 * 下载节点执行期间短暂切换，结束后立即恢复，避免用户下载再次变成 UUID。
 */
export async function createBrowserDownloadController(
  context: BrowserContext,
  options: { normalDir: string; artifactsDir: string },
): Promise<BrowserDownloadController> {
  mkdirSync(options.normalDir, { recursive: true, mode: 0o700 });
  mkdirSync(options.artifactsDir, { recursive: true, mode: 0o700 });
  const browser = context.browser();
  if (!browser) {
    throw behaviorError(new Error('持久化浏览器没有 browser CDP endpoint'));
  }

  let session: CDPSession;
  try {
    session = await browser.newBrowserCDPSession();
  } catch (error) {
    throw behaviorError(error);
  }

  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };
  const setBehavior = (
    behavior: 'allow' | 'allowAndName',
    directory: string,
    eventsEnabled: boolean,
  ): Promise<void> => session.send('Browser.setDownloadBehavior', {
    behavior,
    downloadPath: directory,
    eventsEnabled,
  }).then(() => undefined);

  try {
    await setBehavior('allow', options.normalDir, false);
  } catch (error) {
    await session.detach().catch(() => undefined);
    throw behaviorError(error);
  }

  return {
    withArtifacts: <T>(operation: () => Promise<T>): Promise<T> => enqueue(async () => {
      await setBehavior('allowAndName', options.artifactsDir, true);
      try {
        return await operation();
      } finally {
        await setBehavior('allow', options.normalDir, false);
      }
    }),
    openDownloadsPage: () => enqueue(async () => {
      try {
        const targets = await session.send('Target.getTargets');
        const existing = targets.targetInfos.find((target) => target.type === 'page' &&
          (target.url === 'chrome://downloads' || target.url.startsWith('chrome://downloads/')));
        const targetId = existing?.targetId ?? (await session.send('Target.createTarget', {
          url: 'chrome://downloads',
        })).targetId;
        await session.send('Target.activateTarget', { targetId });
      } catch (error) {
        throw new ShadowEdgeError(
          'E_DOWNLOAD_OPEN_FAILED',
          '无法打开浏览器下载页，请重试',
          { retryable: true, cause: error },
        );
      }
    }),
    close: async () => {
      await queue.catch(() => undefined);
      await session.detach().catch(() => undefined);
    },
  };
}

export function downloadArtifactsDir(userDataDir: string): string {
  return join(userDataDir, '.download-artifacts');
}

export function resolveDownloadsDir(configured?: string): string {
  return resolve(configured ?? join(process.cwd(), 'data', 'downloads'));
}
