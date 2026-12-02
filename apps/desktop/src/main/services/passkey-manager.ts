import { ShadowEdgeError } from '@shadowedge/core';
import type {
  AccountCredential,
  PasskeyCredentialInfo,
  PasskeyCredentialMaterial,
  Uuid,
} from '@shadowedge/core';
import type { BrowserContext, CDPSession, Page } from 'patchright';
import { parsePasskeyMaterial, type PasskeyRepository } from './passkey-repository.js';

interface PasskeyAttachment {
  page: Page;
  session: CDPSession;
  authenticatorId: string;
  restoring: boolean;
}

interface PendingRegistration {
  account: AccountCredential;
  resolve: (info: PasskeyCredentialInfo) => void;
  reject: (error: ShadowEdgeError) => void;
  timer: NodeJS.Timeout;
}

interface ProfilePasskeyRuntime {
  context: BrowserContext;
  attachments: Map<Page, Promise<PasskeyAttachment>>;
  assertionQueue: Promise<void>;
  pending?: PendingRegistration;
  onPage: (page: Page) => void;
}

interface PasskeyManagerHooks {
  onRegistered?: (info: PasskeyCredentialInfo) => void;
  onAsserted?: (info: PasskeyCredentialInfo) => void;
  onError?: (error: unknown) => void;
}

export function passkeyRpMatchesOrigin(rpId: string, origin: string): boolean {
  const hostname = new URL(origin).hostname.toLowerCase();
  const normalizedRp = rpId.toLowerCase();
  return hostname === normalizedRp || hostname.endsWith(`.${normalizedRp}`);
}

/** 每个页面使用真实 CDP WebAuthn 验证器；网页和渲染进程都拿不到私钥。 */
export class PasskeyManager {
  private readonly runtimes = new Map<Uuid, ProfilePasskeyRuntime>();

  constructor(
    private readonly repository: PasskeyRepository,
    private readonly hooks: PasskeyManagerHooks = {},
    private readonly registrationTimeoutMs = 5 * 60 * 1000,
  ) {}

  async attachProfile(profileId: Uuid, context: BrowserContext): Promise<void> {
    if (this.runtimes.has(profileId)) {
      const existing = this.runtimes.get(profileId)!;
      await Promise.all(existing.context.pages().map((page) => this.attachPage(profileId, page)));
      return;
    }
    const runtime: ProfilePasskeyRuntime = {
      context,
      attachments: new Map(),
      assertionQueue: Promise.resolve(),
      onPage: () => undefined,
    };
    runtime.onPage = (page) => {
      void this.attachPage(profileId, page).catch((error) => this.hooks.onError?.(error));
    };
    this.runtimes.set(profileId, runtime);
    context.on('page', runtime.onPage);
    await Promise.all(context.pages().map((page) => this.attachPage(profileId, page)));
  }

  async register(account: AccountCredential): Promise<PasskeyCredentialInfo> {
    const runtime = this.runtimes.get(account.profileId);
    if (!runtime) {
      throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '请先启动所属环境并打开账号对应的网站');
    }
    if (runtime.pending) {
      throw new ShadowEdgeError('E_PROFILE_BUSY', '当前环境已有一个等待完成的 Passkey 创建操作');
    }
    const page = findAccountPage(runtime.context, account.origin);
    await this.attachPage(account.profileId, page).catch((error: unknown) => {
      throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '当前内核无法启用 Passkey 验证器', {
        retryable: true,
        cause: error,
      });
    });
    return new Promise<PasskeyCredentialInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!runtime.pending) return;
        runtime.pending = undefined;
        reject(new ShadowEdgeError('E_PASSKEY_TIMEOUT', '等待网站创建 Passkey 超时，请重试', { retryable: true }));
      }, this.registrationTimeoutMs);
      runtime.pending = { account, resolve, reject, timer };
    });
  }

  cancelRegistration(accountId: Uuid): void {
    for (const runtime of this.runtimes.values()) {
      if (runtime.pending?.account.id !== accountId) continue;
      this.settlePending(runtime, undefined, new ShadowEdgeError('E_PASSKEY_CANCELLED', '已取消 Passkey 创建'));
      return;
    }
  }

  async deleteCredential(id: Uuid): Promise<PasskeyCredentialInfo> {
    const info = this.repository.get(id);
    if (!info) throw new ShadowEdgeError('E_PASSKEY_NOT_FOUND', 'Passkey 不存在或已删除');
    const material = this.repository.reveal(id);
    const runtime = this.runtimes.get(info.profileId);
    if (runtime) {
      const attachmentResults = await Promise.allSettled(runtime.attachments.values());
      if (attachmentResults.some((result) => result.status === 'rejected')) {
        throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '当前浏览器验证器尚未就绪，请稍后重试删除', { retryable: true });
      }
      const attachments = attachmentResults.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      for (const attachment of attachments) {
        if (attachment.page.isClosed()) continue;
        await attachment.session.send('WebAuthn.removeCredential', {
          authenticatorId: attachment.authenticatorId,
          credentialId: material.credentialId,
        }).catch((error: unknown) => {
          throw new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '无法从当前浏览器卸载 Passkey，请重试', {
            retryable: true,
            cause: error,
          });
        });
      }
    }
    return this.repository.delete(id);
  }

  async reloadProfile(profileId: Uuid): Promise<void> {
    const context = this.runtimes.get(profileId)?.context;
    await this.detachProfile(profileId);
    if (context) await this.attachProfile(profileId, context).catch((error: unknown) => this.hooks.onError?.(error));
  }

  async detachProfile(profileId: Uuid): Promise<void> {
    const runtime = this.runtimes.get(profileId);
    if (!runtime) return;
    this.runtimes.delete(profileId);
    runtime.context.off('page', runtime.onPage);
    if (runtime.pending) {
      this.settlePending(runtime, undefined, new ShadowEdgeError('E_PASSKEY_CANCELLED', '环境已停止，Passkey 创建已取消'));
    }
    const attachments = await Promise.allSettled(runtime.attachments.values());
    await Promise.all(attachments.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value.session.detach().catch(() => undefined)] : [],
    ));
  }

  private async attachPage(profileId: Uuid, page: Page): Promise<PasskeyAttachment> {
    const runtime = this.runtimes.get(profileId);
    if (!runtime) throw new ShadowEdgeError('E_PROFILE_NOT_RUNNING', '环境已停止');
    const existing = runtime.attachments.get(page);
    if (existing) return existing;
    const pending = this.createAttachment(profileId, page).catch((error: unknown) => {
      runtime.attachments.delete(page);
      throw error;
    });
    runtime.attachments.set(page, pending);
    return pending;
  }

  private async createAttachment(profileId: Uuid, page: Page): Promise<PasskeyAttachment> {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('WebAuthn.enable', { enableUI: false });
      const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          ctap2Version: 'ctap2_1',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          automaticPresenceSimulation: true,
          isUserVerified: true,
          defaultBackupEligibility: false,
          defaultBackupState: false,
        },
      });
      // 恢复时不监听 credentialAdded，避免 addCredential 被误认为用户新创建。
      for (const { material } of this.repository.listMaterials(profileId)) {
        await session.send('WebAuthn.addCredential', { authenticatorId, credential: material });
      }
      const attachment: PasskeyAttachment = { page, session, authenticatorId, restoring: false };
      session.on('WebAuthn.credentialAdded', (event) => {
        if (attachment.restoring) return;
        void this.credentialAdded(profileId, attachment, event.credential).catch((error) => this.hooks.onError?.(error));
      });
      session.on('WebAuthn.credentialAsserted', (event) => {
        const runtime = this.runtimes.get(profileId);
        if (!runtime || attachment.restoring) return;
        runtime.assertionQueue = runtime.assertionQueue
          .then(() => this.credentialAsserted(profileId, attachment, event.credential))
          .catch((error: unknown) => this.hooks.onError?.(error));
      });
      return attachment;
    } catch (error) {
      await session.detach().catch(() => undefined);
      throw error;
    }
  }

  private async credentialAdded(profileId: Uuid, source: PasskeyAttachment, input: unknown): Promise<void> {
    const runtime = this.runtimes.get(profileId);
    if (!runtime?.pending) return;
    const material = parsePasskeyMaterial(input);
    if (!passkeyRpMatchesOrigin(material.rpId, runtime.pending.account.origin)) {
      this.settlePending(runtime, undefined, new ShadowEdgeError(
        'E_PASSKEY_ORIGIN_MISMATCH',
        `网站创建的 Passkey 属于 ${material.rpId}，与账号 Origin 不匹配`,
      ));
      return;
    }
    const info = this.repository.create(runtime.pending.account, material);
    this.hooks.onRegistered?.(info);
    await this.distributeCredential(profileId, source, material, false);
    this.settlePending(runtime, info);
  }

  private async credentialAsserted(profileId: Uuid, source: PasskeyAttachment, input: unknown): Promise<void> {
    const material = parsePasskeyMaterial(input);
    const info = this.repository.recordAssertion(profileId, material);
    if (!info) return;
    this.hooks.onAsserted?.(info);
    await this.distributeCredential(profileId, source, material, true);
  }

  private async distributeCredential(
    profileId: Uuid,
    source: PasskeyAttachment,
    material: PasskeyCredentialMaterial,
    replaceExisting: boolean,
  ): Promise<void> {
    const runtime = this.runtimes.get(profileId);
    if (!runtime) return;
    const results = await Promise.allSettled(runtime.attachments.values());
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const attachment = result.value;
      if (attachment === source || attachment.page.isClosed()) continue;
      attachment.restoring = true;
      try {
        if (replaceExisting) {
          // 注册前已打开的页面可能尚未拥有此凭据；移除失败仍要继续尝试添加。
          await attachment.session.send('WebAuthn.removeCredential', {
            authenticatorId: attachment.authenticatorId,
            credentialId: material.credentialId,
          }).catch(() => undefined);
        }
        await attachment.session.send('WebAuthn.addCredential', {
          authenticatorId: attachment.authenticatorId,
          credential: material,
        });
      } catch (error) {
        this.hooks.onError?.(new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', '跨标签页同步 Passkey 计数器失败', {
          retryable: true,
          cause: error,
        }));
      } finally {
        attachment.restoring = false;
      }
    }
  }

  private settlePending(
    runtime: ProfilePasskeyRuntime,
    info?: PasskeyCredentialInfo,
    error?: ShadowEdgeError,
  ): void {
    const pending = runtime.pending;
    if (!pending) return;
    runtime.pending = undefined;
    clearTimeout(pending.timer);
    if (info) pending.resolve(info);
    else pending.reject(error ?? new ShadowEdgeError('E_PASSKEY_UNAVAILABLE', 'Passkey 创建未完成'));
  }
}

function findAccountPage(context: BrowserContext, origin: string): Page {
  const pages = context.pages();
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    const page = pages[index]!;
    try {
      if (new URL(page.url()).origin === origin) return page;
    } catch {
      // 忽略 about:blank 等没有有效 Origin 的页面。
    }
  }
  throw new ShadowEdgeError('E_ACCOUNT_ORIGIN_MISMATCH', `请在所属环境中先打开 ${origin}，再开始创建 Passkey`);
}
