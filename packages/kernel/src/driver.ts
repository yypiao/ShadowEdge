import type { BrowserProfile, LaunchOptions, ProfileProxyStatus, TabNetworkRouting, TabProxyMode, Uuid } from '@shadowedge/core';
import type { BrowserContext, Page } from 'patchright';
import type { UpstreamHop } from '@shadowedge/proxy';

/** 给 Chromium 的代理配置：永远指向本机中继（T8），驱动不感知真实代理。 */
export interface ResolvedProxy {
  server: string;
  username?: string;
  password?: string;
  /** 手动锁定链路的独立本机入口；仅在主备均可用时提供。 */
  chainServers?: {
    primary: string;
    backup: string;
  };
}

/** 已解析的真实代理（handlers 层从加密仓储取出后注入，内核不接触密文存储）。 */
export interface ResolvedUpstreamProxy {
  /** 用户配置中的线路名称；仅用于原生状态展示，不参与网络连接。 */
  label?: string;
  /** 外部节点路由的会话租约；中继与驱动均不得接触此生命周期回调。 */
  release?: () => Promise<void>;
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** 旧版单前置；新配置使用 upstreams。 */
  upstream?: {
    protocol: 'http' | 'socks5';
    host: string;
    port: number;
    username?: string;
    password?: string;
  };
  /** 完整前置链，按入口 → 出口前一跳排序。 */
  upstreams?: UpstreamHop[];
  /** 未配置显式上级时，仅在直连代理失败后才使用的本地代理链路。 */
  fallbackUpstream?: {
    protocol: 'http' | 'socks5';
    host: string;
    port: number;
    username?: string;
    password?: string;
  };
}

export interface NativeProxyRouteDisplay {
  hasProxy: boolean;
  primaryLabel?: string;
  primaryAddress?: string;
  backupLabel?: string;
  backupAddress?: string;
  primaryExitIp?: string;
}

/** 驱动无关的启动规格：由 BrowserKernel 门面组装，驱动只负责执行。 */
export interface KernelLaunchSpec {
  profile: BrowserProfile;
  options: LaunchOptions;
  proxy?: ResolvedProxy;
  routeDisplay: NativeProxyRouteDisplay;
  /** 用户可见下载目录；缺省由内核门面提供，避免写入 Playwright 临时目录。 */
  downloadsDir?: string;
}

export interface RunningInstance {
  profileId: Uuid;
  pid?: number;
  wsEndpoint?: string;
  startedAt: string;
  /** 实际承载内核（回退时必须显式标记，见 KERNEL_PATCH_PLAN §5）。 */
  kernelUsed?: string;
  /** 浏览器手动关闭或异常退出时通知门面；显式 close 也会触发，由门面去重。 */
  onExit(listener: () => void): void;
  /** 主进程内自动化直接复用当前上下文，无需开放远程调试端口。 */
  getContext?: () => BrowserContext;
  /** 自研内核的浏览器进程原生提示；旧内核或回退驱动不提供此能力。 */
  updateNativeProxyStatus?: (status: ProfileProxyStatus) => Promise<boolean>;
  /** 原生 InfoBar 诊断；不包含代理凭据，仅供主进程隔离验收。 */
  inspectNativeProxyStatus?: () => Promise<{ visibleCount: number; message: string }>;
  /** 自研内核逐 Tab 网络路由；旧内核/Patchright 不提供，调用方必须明确提示。 */
  setTabProxyMode?: (page: Page, mode: TabProxyMode) => Promise<TabNetworkRouting>;
  inspectTabNetworkRouting?: (page: Page) => Promise<TabNetworkRouting>;
  /** 直接激活或创建 chrome://downloads；普通 page.goto 不允许该协议。 */
  openDownloadsPage?: () => Promise<void>;
  /** RPA 下载期间切换到 Playwright artifact 模式，结束后恢复用户下载目录。 */
  withArtifactDownloads?: <T>(operation: () => Promise<T>) => Promise<T>;
  close(): Promise<void>;
}

/**
 * 内核驱动接口（ADR 0003/0004 的供应商中立接缝）。
 * 主实现：PatchrightDriver（Chromium）；备选：CamoufoxDriver（Firefox）。
 * 新驱动必须先通过 packages/kernel/test 的驱动契约测试。
 */
export interface KernelDriver {
  readonly name: string;
  launch(spec: KernelLaunchSpec): Promise<RunningInstance>;
}
