import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthSessionInfo } from '@shadowedge/core';
import { config } from '../config.js';
import type { AuthGrant, AuthService } from '../services/auth-service.js';
import type { AuthContext } from '../services/sync-service.js';

const email = z.string().trim().email().max(320);
const password = z.string().min(6).max(128);
const device = z.object({
  deviceId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(120),
  platform: z.enum(['windows', 'macos', 'linux']),
});

export interface AuthClaims {
  sub: string;
  sid: string;
  workspaceId: string;
  deviceId: string;
}

interface AuthRouteOptions {
  service: AuthService;
}

function claims(request: FastifyRequest): AuthClaims {
  return z.object({ sub: z.string().uuid(), sid: z.string().uuid(), workspaceId: z.string().uuid(), deviceId: z.string().uuid() }).parse(request.user);
}

export function createRequireAuth(service: AuthService): (request: FastifyRequest) => Promise<AuthContext> {
  return async (request) => {
    await request.jwtVerify();
    const value = claims(request);
    await service.assertSession(value.sid, value.sub);
    return { userId: value.sub, workspaceId: value.workspaceId, deviceId: value.deviceId, sessionId: value.sid };
  };
}

function tokenResponse(request: FastifyRequest, grant: AuthGrant) {
  const accessToken = request.server.jwt.sign(
    { sub: grant.user.id, sid: grant.sessionId, workspaceId: grant.workspace.id, deviceId: grant.deviceId },
    { expiresIn: config.accessTokenSeconds },
  );
  const session: AuthSessionInfo = {
    user: grant.user,
    workspace: grant.workspace,
    deviceId: grant.deviceId,
    accessExpiresAt: new Date(Date.now() + config.accessTokenSeconds * 1000).toISOString(),
  };
  return { session, accessToken, refreshToken: grant.refreshToken };
}

export const registerAuthRoutes: FastifyPluginAsync<AuthRouteOptions> = async (app, options) => {
  const { service } = options;
  const requireAuth = createRequireAuth(service);

  app.post('/register', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ email, displayName: z.string().trim().min(1).max(120), password }).parse(request.body);
    const result = await service.register(input.email, input.displayName, input.password);
    return { email: input.email.toLowerCase(), verificationRequired: result.verificationRequired };
  });

  app.post('/verify-email', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ email, code: z.string().regex(/^\d{6}$/) }).parse(request.body);
    const verifiedAt = await service.verifyEmail(input.email, input.code);
    return { email: input.email.toLowerCase(), verifiedAt };
  });

  app.post('/resend-verification', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ email }).parse(request.body);
    await service.resendVerification(input.email);
    return { accepted: true as const };
  });

  app.post('/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ email, password, device }).parse(request.body);
    const grant = await service.login(input.email, input.password, input.device);
    return tokenResponse(request, grant);
  });

  app.post('/refresh', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ refreshToken: z.string().min(20) }).parse(request.body);
    const grant = await service.refresh(input.refreshToken);
    return tokenResponse(request, grant);
  });

  app.post('/logout', async (request) => {
    const value = await requireAuth(request);
    await service.logout(value.sessionId);
    return { loggedOut: true as const };
  });

  app.post('/password/forgot', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ email }).parse(request.body);
    await service.forgotPassword(input.email);
    return { accepted: true as const };
  });

  app.post('/password/reset', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request) => {
    const input = z.object({ token: z.string().min(6), newPassword: password }).parse(request.body);
    return { resetAt: await service.resetPassword(input.token, input.newPassword) };
  });

  app.get('/me', async (request) => {
    const value = await requireAuth(request);
    const result = await service.me(value.userId);
    return { ...result, deviceId: value.deviceId };
  });
};
