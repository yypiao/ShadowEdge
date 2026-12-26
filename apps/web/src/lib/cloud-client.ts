import { ShadowEdgeError, type ErrorCode } from '@shadowedge/core/errors';
import { BRAND } from './brand.js';
import type {
  AuthSessionInfo,
  AutofillTicketResult,
  CloudAccount,
  CloudAccountInput,
  CloudAuditEvent,
  CloudOwnerScope,
  CloudProfile,
  CloudProfileCreateInput,
  CloudProfileGroup,
  CloudProfileGroupInput,
  CloudProfileLease,
  CloudProfilePatchInput,
  CloudProfileStateMeta,
  CloudProxy,
  CloudProxyInput,
  CloudRpaWorkflow,
  CloudRpaWorkflowInput,
  LaunchTicketResult,
  OrganizationCurrentResult,
  OrganizationDirectory,
  OrganizationInviteInput,
  ProbeTicketResult,
  ProfileHealthCheckTicketResult,
  ProxyHealth,
  Uuid,
} from '@shadowedge/core';

export interface AuthTokenBundle {
  session: AuthSessionInfo;
  accessToken: string;
  refreshToken: string;
}

export interface CloudClientConfig {
  getBaseUrl: () => string;
  getTokens: () => AuthTokenBundle | undefined;
  getScope: () => CloudOwnerScope | undefined;
  onTokensUpdated: (tokens: AuthTokenBundle) => void;
  onSessionExpired: () => void;
}

interface RawApiError {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

function toErrorCode(value: string | undefined): ErrorCode {
  return (value as ErrorCode | undefined) ?? 'E_INTERNAL';
}

export class CloudApiClient {
  private refreshInFlight: Promise<AuthTokenBundle> | undefined;
  private ecoRefreshInFlight: Promise<string | null> | undefined;

  constructor(private readonly cfg: CloudClientConfig) {}

  private async refreshEcoAccessToken(): Promise<string | null> {
    if (typeof localStorage === 'undefined') return null;
    const refreshToken = localStorage.getItem('eco_refresh_token') || '';
    if (!refreshToken) return null;
    if (this.ecoRefreshInFlight) return this.ecoRefreshInFlight;
    this.ecoRefreshInFlight = (async () => {
      try {
        const resp = await fetch('/eco-api/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken }),
        });
        if (!resp.ok) return null;
        const data = (await resp.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
        };
        if (!data.access_token) return null;
        localStorage.setItem('eco_access_token', data.access_token);
        localStorage.setItem('auth_token', data.access_token);
        if (data.refresh_token) {
          localStorage.setItem('eco_refresh_token', data.refresh_token);
        }
        const cur = this.cfg.getTokens();
        if (cur) {
          this.cfg.onTokensUpdated({ ...cur, accessToken: data.access_token });
        }
        return data.access_token;
      } catch {
        return null;
      } finally {
        this.ecoRefreshInFlight = undefined;
      }
    })();
    return this.ecoRefreshInFlight;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { auth?: boolean; retryOn401?: boolean } = {},
  ): Promise<T> {
    const authRequired = options.auth !== false;
    const retryOn401 = options.retryOn401 !== false;
    const baseUrl = this.cfg.getBaseUrl().replace(/\/+$/, '');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const tokens = this.cfg.getTokens();
    const liveEcoToken =
      typeof localStorage !== 'undefined' ? localStorage.getItem('eco_access_token') || '' : '';
    const effectiveToken = liveEcoToken || tokens?.accessToken || '';

    if (authRequired) {
      if (!effectiveToken) {
        throw new ShadowEdgeError('E_AUTH_REQUIRED', `请先登录${BRAND.displayName}云端账号`);
      }
      headers.Authorization = `Bearer ${effectiveToken}`;
      const ecoWs =
        (typeof localStorage !== 'undefined' &&
          (localStorage.getItem('eco_active_workspace_id') ||
            localStorage.getItem('active_workspace_id'))) ||
        tokens?.session?.workspace?.id;
      const scope = this.cfg.getScope();
      if (scope) {
        headers['X-Owner-Type'] = scope.ownerType;
        headers['X-Owner-ID'] = scope.ownerType === 'personal' && ecoWs ? ecoWs : scope.ownerId;
      }
      if (ecoWs) {
        headers['X-Workspace-ID'] = ecoWs;
      }
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '无法连接云端控制面服务，请检查网络或服务地址', {
        retryable: true,
        cause: error,
      });
    }

    if (response.status === 401 && authRequired && retryOn401) {
      const renewedEco = await this.refreshEcoAccessToken();
      if (renewedEco) {
        return this.request<T>(method, path, body, { auth: true, retryOn401: false });
      }
      if (tokens?.refreshToken) {
        try {
          await this.refreshTokens(tokens.refreshToken);
          return this.request<T>(method, path, body, { auth: true, retryOn401: false });
        } catch {
          this.cfg.onSessionExpired();
          throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '登录状态已过期，请重新登录');
        }
      }
    }

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as unknown) : undefined;
    if (!response.ok) {
      const errBody = (parsed ?? {}) as RawApiError;
      throw new ShadowEdgeError(
        toErrorCode(errBody.code),
        errBody.message ?? `请求失败 (HTTP ${response.status})`,
        { details: errBody.details, retryable: Boolean(errBody.retryable) },
      );
    }
    return parsed as T;
  }

  private async refreshTokens(refreshToken: string): Promise<AuthTokenBundle> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const pending = this.request<AuthTokenBundle>(
      'POST',
      '/v1/auth/refresh',
      { refreshToken },
      { auth: false, retryOn401: false },
    ).then((bundle) => {
      this.cfg.onTokensUpdated(bundle);
      return bundle;
    });
    this.refreshInFlight = pending;
    try {
      return await pending;
    } finally {
      this.refreshInFlight = undefined;
    }
  }

  // ---- Auth ----
  healthCheck(): Promise<{ status: string; ts: string }> {
    return this.request('GET', '/healthz', undefined, { auth: false });
  }

  register(input: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<{
    email: string;
    verificationRequired: boolean;
  }> {
    return this.request('POST', '/v1/auth/register', input, { auth: false });
  }

  login(input: {
    email: string;
    password: string;
    device: {
      deviceId: string;
      name: string;
      platform: 'macos' | 'windows' | 'linux';
    };
  }): Promise<AuthTokenBundle> {
    return this.request('POST', '/v1/auth/login', input, { auth: false });
  }

  logout(): Promise<void> {
    return this.request('POST', '/v1/auth/logout', undefined, { auth: true, retryOn401: false });
  }

  // ---- Organization ----
  getCurrentOrganization(): Promise<OrganizationCurrentResult> {
    return this.request('GET', '/v1/organizations/current');
  }

  createOrganization(name: string): Promise<unknown> {
    return this.request('POST', '/v1/organizations', { name });
  }

  listOrganizationMembers(): Promise<OrganizationDirectory> {
    return this.request('GET', '/v1/organizations/current/members');
  }

  inviteOrganizationMember(input: OrganizationInviteInput): Promise<unknown> {
    return this.request('POST', '/v1/organizations/current/invitations', input);
  }

  revokeOrganizationInvitation(invitationId: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/organizations/current/invitations/${invitationId}`);
  }

  removeOrganizationMember(membershipId: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/organizations/current/members/${membershipId}`);
  }

  // ---- Groups ----
  listGroups(): Promise<CloudProfileGroup[]> {
    return this.request('GET', '/v1/profile-groups');
  }

  saveGroup(input: CloudProfileGroupInput): Promise<CloudProfileGroup> {
    return this.request('POST', '/v1/profile-groups', input);
  }

  deleteGroup(id: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/profile-groups/${id}`);
  }

  // ---- Proxies ----
  listProxies(): Promise<CloudProxy[]> {
    return this.request('GET', '/v1/proxies');
  }

  upsertProxy(input: CloudProxyInput): Promise<CloudProxy> {
    return this.request('POST', '/v1/proxies', input);
  }

  deleteProxy(id: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/proxies/${id}`);
  }

  issueProbeTicket(proxyId: Uuid): Promise<ProbeTicketResult> {
    return this.request('POST', `/v1/proxies/${proxyId}/probe-ticket`, {});
  }

  updateProxyHealth(proxyId: Uuid, health: ProxyHealth): Promise<void> {
    return this.request('PUT', `/v1/proxies/${proxyId}/health`, health);
  }

  // ---- Profiles ----
  listProfiles(view: 'active' | 'trash' = 'active'): Promise<CloudProfile[]> {
    return this.request('GET', `/v1/profiles?view=${view}`);
  }

  createProfile(input: CloudProfileCreateInput): Promise<CloudProfile> {
    return this.request('POST', '/v1/profiles', input);
  }

  updateProfile(id: Uuid, patch: CloudProfilePatchInput): Promise<CloudProfile> {
    return this.request('PATCH', `/v1/profiles/${id}`, patch);
  }

  softDeleteProfile(id: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/profiles/${id}`);
  }

  restoreProfile(id: Uuid): Promise<CloudProfile> {
    return this.request('POST', `/v1/profiles/${id}/restore`, {});
  }

  permanentDeleteProfile(id: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/profiles/${id}/permanent`);
  }

  issueLaunchTicket(profileId: Uuid): Promise<LaunchTicketResult> {
    return this.request('POST', `/v1/profiles/${profileId}/launch-ticket`, {});
  }

  issueProfileHealthCheckTicket(profileId: Uuid): Promise<ProfileHealthCheckTicketResult> {
    return this.request('POST', `/v1/profiles/${profileId}/health-check-ticket`, {});
  }

  forceReleaseLease(profileId: Uuid): Promise<void> {
    return this.request('POST', `/v1/profiles/${profileId}/lease/force-release`, {});
  }

  listProfileStates(profileId: Uuid, limit = 15): Promise<CloudProfileStateMeta[]> {
    return this.request('GET', `/v1/profiles/${profileId}/states?limit=${limit}`);
  }

  restoreProfileState(profileId: Uuid, generation: number): Promise<CloudProfileStateMeta> {
    return this.request('POST', `/v1/profiles/${profileId}/states/${generation}/restore`, {});
  }

  // ---- Accounts ----
  listAccounts(profileId?: Uuid): Promise<CloudAccount[]> {
    const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
    return this.request('GET', `/v1/accounts${query}`);
  }

  upsertAccount(input: CloudAccountInput): Promise<CloudAccount> {
    return this.request('POST', '/v1/accounts', input);
  }

  deleteAccount(id: Uuid): Promise<void> {
    return this.request('DELETE', `/v1/accounts/${id}`);
  }

  issueAutofillTicket(accountId: Uuid): Promise<AutofillTicketResult> {
    return this.request('POST', `/v1/accounts/${accountId}/autofill-ticket`, {});
  }

  // ---- RPA, Leases & Audit ----
  listRpaWorkflows(): Promise<CloudRpaWorkflow[]> {
    return this.request('GET', '/v1/rpa/workflows');
  }

  saveRpaWorkflow(input: CloudRpaWorkflowInput): Promise<CloudRpaWorkflow> {
    return this.request('POST', '/v1/rpa/workflows', input);
  }

  listActiveLeases(): Promise<CloudProfileLease[]> {
    return this.request('GET', '/v1/leases');
  }

  listAuditEvents(limit = 60): Promise<CloudAuditEvent[]> {
    return this.request('GET', `/v1/audit/events?limit=${limit}`);
  }
}
