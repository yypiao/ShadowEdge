import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import type { Pool } from 'mysql2/promise';
import { createConsoleLogger, isShadowEdgeError } from '@shadowedge/core';
import { registerAuthRoutes } from './modules/auth.js';
import { config, validateProductionConfig } from './config.js';
import { createDatabasePool, migrateDatabase } from './db.js';
import { AuthService } from './services/auth-service.js';
import { PersonalSyncService } from './services/sync-service.js';
import { createWorkspaceKeyVault } from './services/workspace-key-vault.js';
import { registerPersonalSyncRoutes } from './modules/personal-sync.js';
import { createMailer, type Mailer } from './services/mailer.js';

const logger = createConsoleLogger({ component: 'server' });

export interface BuildAppOptions {
  pool?: Pool;
  mailer?: Mailer;
  migrate?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  validateProductionConfig();
  const pool = options.pool ?? createDatabasePool();
  if (options.migrate !== false) await migrateDatabase(pool);
  const authService = new AuthService(pool, options.mailer ?? createMailer());
  const syncService = new PersonalSyncService(pool, createWorkspaceKeyVault(config.syncMasterKey, config.jwtSecret));
  const app = Fastify({ logger: false, trustProxy: process.env.TRUST_PROXY === 'true' });

  await app.register(jwt, { secret: config.jwtSecret });
  await app.register(cors, { origin: config.corsOrigin });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });

  app.setErrorHandler((error, _request, reply) => {
    if (isShadowEdgeError(error)) {
      const status = error.code === 'E_PERMISSION_DENIED' ? 403
        : error.code === 'E_AUTH_REQUIRED' || error.code === 'E_AUTH_SESSION_EXPIRED' ? 401
          : error.code === 'E_SYNC_CONFLICT' || error.code === 'E_CONFIGURATION_BIND_CONFLICT' ? 409
            : error.code === 'E_AUTH_RATE_LIMITED' ? 429 : 400;
      return reply.status(status).send(error.toJSON());
    }
    if (error instanceof ZodError) {
      return reply.status(400).send({
        code: 'E_INVALID_INPUT', message: '请求参数无效', retryable: false,
        details: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
      });
    }
    if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 401) {
      return reply.status(401).send({ code: 'E_AUTH_SESSION_EXPIRED', message: '登录凭证无效或已过期', retryable: false });
    }
    if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 429) {
      return reply.status(429).send({ code: 'E_AUTH_RATE_LIMITED', message: '请求过于频繁，请稍后重试', retryable: true });
    }
    logger.error('未处理异常', { error: String(error) });
    return reply.status(500).send({ code: 'E_INTERNAL', message: '服务器内部错误', retryable: true });
  });

  app.get('/healthz', async () => ({ status: 'ok', ts: new Date().toISOString() }));
  await app.register(registerAuthRoutes, { prefix: '/v1/auth', service: authService });
  await app.register(registerPersonalSyncRoutes, { prefix: '/v1/personal-sync', authService, syncService });
  app.addHook('onClose', async () => { await pool.end(); });
  return app;
}

async function main(): Promise<void> {
  const app = await buildApp();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info('ShadowEdge server 已启动', { port: config.port });
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntrypoint) {
  main().catch((error: unknown) => {
    logger.error('启动失败', { error: String(error) });
    process.exitCode = 1;
  });
}
