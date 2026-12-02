import type { IpcChannel, IpcEventName } from './ipc.js';
import type { Permission } from './organization.js';

/**
 * public 可匿名调用；authenticated 需要应用登录态；local 仅使用本机所有权策略。
 * resource 在个人工作区沿用所有权检查，在组织资源上还必须通过对应 Permission 鉴权。
 */
export type IpcAccessRule =
  | { readonly kind: 'public' }
  | { readonly kind: 'authenticated' }
  | { readonly kind: 'local' }
  | { readonly kind: 'resource'; readonly permission: Permission };

const PUBLIC: IpcAccessRule = { kind: 'public' };
const AUTHENTICATED: IpcAccessRule = { kind: 'authenticated' };
const LOCAL: IpcAccessRule = { kind: 'local' };
const resource = (permission: Permission): IpcAccessRule => ({ kind: 'resource', permission });

/** Record 强制新增 IpcApi 通道同步补充分类，不能默认放行。 */
export const IPC_ACCESS_RULES: Readonly<Record<IpcChannel, IpcAccessRule>> = {
  'auth:register': PUBLIC,
  'auth:verifyEmail': PUBLIC,
  'auth:resendVerification': PUBLIC,
  'auth:login': PUBLIC,
  'auth:logout': AUTHENTICATED,
  'auth:forgotPassword': PUBLIC,
  'auth:resetPassword': PUBLIC,
  'auth:getSession': PUBLIC,
  'auth:getServerConfig': PUBLIC,
  'auth:setServerConfig': PUBLIC,
  'auth:checkServer': PUBLIC,
  'configurationBinding:getStatus': LOCAL,
  'configurationBinding:bindCurrentWorkspace': AUTHENTICATED,
  'configurationBinding:unbindCurrentWorkspace': AUTHENTICATED,
  'configurationBinding:retry': AUTHENTICATED,
  'sync:getStatus': LOCAL,
  'sync:now': AUTHENTICATED,
  'sync:getRecoveryKey': AUTHENTICATED,
  'sync:restore': AUTHENTICATED,
  'profile:list': resource('profile:read'),
  'profile:get': resource('profile:read'),
  'profile:create': resource('profile:write'),
  'profileGroup:list': resource('profile:read'),
  'profileGroup:save': resource('profile:write'),
  'profileGroup:delete': resource('profile:write'),
  'profile:createMany': resource('profile:write'),
  'profile:update': resource('profile:write'),
  'profile:updateMany': resource('profile:write'),
  'profile:prepareKernelUpgrade': resource('profile:write'),
  'profile:commitKernelUpgrade': resource('profile:write'),
  'profile:delete': resource('profile:delete'),
  'profile:restore': resource('profile:delete'),
  'profile:deletePermanent': resource('profile:delete'),
  'platformPolicy:list': LOCAL,
  'profile:switchSite': resource('profile:write'),
  'profile:launch': resource('profile:launch'),
  'profile:getProxyStatus': resource('profile:read'),
  'profile:checkProxyChain': resource('profile:read'),
  'profile:restorePrimaryProxy': resource('profile:write'),
  'profile:listProxyResourceRoutes': resource('profile:read'),
  'profile:upsertProxyResourceRoute': resource('profile:write'),
  'profile:deleteProxyResourceRoute': resource('profile:write'),
  'profile:launchMany': resource('profile:launch'),
  'profile:close': resource('profile:stop'),
  'profile:closeMany': resource('profile:stop'),
  'profile:export': resource('profile:export'),
  'profile:import': resource('profile:write'),
  'profileState:listVersions': resource('profile:read'),
  'profileState:checkpoint': resource('profile:write'),
  'profileState:restore': resource('profile:write'),
  'workspace:exportBackup': resource('profile:export'),
  'workspace:previewBackup': resource('profile:export'),
  'workspace:restoreBackup': resource('profile:write'),
  'fingerprint:preview': LOCAL,
  'fingerprint:audit': resource('profile:read'),
  'fingerprint:resolveProxyOverrides': resource('proxy:use'),
  'audit:list': resource('audit:read'),
  'kernel:getStatus': LOCAL,
  'kernel:configure': LOCAL,
  'kernelDistribution:status': LOCAL,
  'kernelDistribution:install': LOCAL,
  'kernelDistribution:activate': LOCAL,
  'proxy:list': resource('proxy:read'),
  'proxy:upsert': resource('proxy:write'),
  'proxy:revealSecret': resource('proxy:write'),
  'proxy:delete': resource('proxy:write'),
  'proxy:check': resource('proxy:read'),
  'proxy:importBulk': resource('proxy:write'),
  'clashVerge:listNodes': LOCAL,
  'clashVerge:selectNode': resource('proxy:write'),
  'account:listWorkspace': resource('profile:read'),
  'account:list': resource('profile:read'),
  'account:listDeleted': resource('profile:read'),
  'account:upsert': resource('credential:write'),
  'account:delete': resource('credential:write'),
  'account:restore': resource('credential:write'),
  'account:deletePermanently': resource('credential:write'),
  'account:autofill': resource('credential:use'),
  'passkey:list': resource('profile:read'),
  'passkey:register': resource('credential:write'),
  'passkey:cancelRegistration': resource('credential:write'),
  'passkey:delete': resource('credential:write'),
  'rpa:list': resource('rpa:read'),
  'rpa:save': resource('rpa:publish'),
  'rpa:delete': resource('rpa:publish'),
  'rpa:run': resource('rpa:run'),
  'rpa:startRecording': resource('rpa:publish'),
  'rpa:stopRecording': resource('rpa:publish'),
  'rpa:setSchedule': resource('rpa:publish'),
  'rpa:listSchedules': resource('rpa:read'),
  'rpa:get': resource('rpa:read'),
  'rpa:listRuns': resource('rpa:read'),
  'rpa:cancel': resource('rpa:run'),
  'rpa:openArtifact': resource('rpa:read'),
  'app:info': PUBLIC,
};

/** 主进程主动事件也按同一模型分类，避免只保护请求通道而泄露事件元数据。 */
export const IPC_EVENT_ACCESS_RULES: Readonly<Record<IpcEventName, IpcAccessRule>> = {
  'auth:sessionChanged': PUBLIC,
  'configurationBinding:changed': LOCAL,
  'profile:status': resource('profile:read'),
  'proxy:health': resource('proxy:read'),
  'proxy:routeChanged': resource('profile:read'),
  'rpa:progress': resource('rpa:read'),
  'sync:progress': AUTHENTICATED,
  'app:toast': LOCAL,
};
