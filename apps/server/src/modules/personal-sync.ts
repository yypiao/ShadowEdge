import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../services/auth-service.js';
import { createRequireAuth } from './auth.js';
import { PersonalSyncService } from '../services/sync-service.js';

const resourceCounts = z.object({
  profiles: z.number().int().nonnegative(), proxies: z.number().int().nonnegative(),
  profileGroups: z.number().int().nonnegative(), rpaWorkflows: z.number().int().nonnegative(),
});
const envelope = z.object({
  ciphertext: z.string().min(1).max(8_000_000), wrappedKey: z.string().min(1).max(4096), iv: z.string().min(1).max(128),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/), keyVersion: z.number().int().positive(), schemaVersion: z.number().int().positive(),
});
const syncObject = z.object({
  workspaceId: z.string().uuid(), resourceType: z.enum(['profile', 'proxy', 'profile-group', 'account-credential', 'rpa-workflow', 'rpa-schedule', 'proxy-resource-route']),
  resourceId: z.string().min(1).max(128), revision: z.number().int().positive(), changeSeq: z.number().int().nonnegative().optional(),
  deleted: z.boolean(), envelope,
});
const syncObjectInput = syncObject.extend({ baseChangeSeq: z.number().int().nonnegative() });

interface Options { authService: AuthService; syncService: PersonalSyncService }

export const registerPersonalSyncRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  const requireAuth = createRequireAuth(options.authService);
  const service = options.syncService;

  app.post('/bindings', async (request) => {
    const auth = await requireAuth(request);
    const input = z.object({
      localWorkspaceId: z.string().uuid(), deviceId: z.string().uuid(), idempotencyKey: z.string().min(8).max(120),
      configSchemaVersion: z.number().int().positive(), manifestHash: z.string().regex(/^[a-f0-9]{64}$/), resourceCounts,
    }).parse(request.body);
    return service.createBinding(auth, input);
  });
  app.post('/bindings/:bindingId/confirm', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ bindingId: z.string().uuid() }).parse(request.params);
    const input = z.object({ manifestHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.body);
    return service.confirmBinding(auth, params.bindingId, input.manifestHash);
  });
  app.get('/bindings/:bindingId', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ bindingId: z.string().uuid() }).parse(request.params);
    return service.getBinding(auth, params.bindingId);
  });
  app.delete('/bindings/:bindingId', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ bindingId: z.string().uuid() }).parse(request.params);
    await service.unbind(auth, params.bindingId);
    return { unbound: true as const };
  });

  app.get('/state', async (request) => service.deviceState(await requireAuth(request)));
  app.put('/devices/current', async (request) => {
    const auth = await requireAuth(request);
    const input = z.object({
      publicKey: z.string().min(20).max(8192), wrappedWorkspaceKey: z.string().min(20).max(8192).optional(),
      recoveryWrappedKey: z.string().min(20).max(8192).optional(), recoveryKeyHint: z.string().max(24).optional(),
    }).parse(request.body);
    return service.registerDevice(auth, input);
  });

  app.post('/snapshots', async (request) => {
    const auth = await requireAuth(request);
    const input = z.object({
      idempotencyKey: z.string().min(8).max(120), expectedBaseChangeSeq: z.number().int().nonnegative(),
      manifestHash: z.string().regex(/^[a-f0-9]{64}$/), objects: z.array(syncObject).max(2000),
    }).parse(request.body);
    return service.createSnapshot(auth, input);
  });
  app.post('/snapshots/:snapshotId/commit', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ snapshotId: z.string().uuid() }).parse(request.params);
    const input = z.object({ manifestHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.body);
    return service.commitSnapshot(auth, params.snapshotId, input.manifestHash);
  });
  app.post('/changes', async (request) => {
    const auth = await requireAuth(request);
    const input = z.object({ baseChangeSeq: z.number().int().nonnegative(), objects: z.array(syncObjectInput).min(1).max(500) }).parse(request.body);
    return service.push(auth, input);
  });
  app.get('/changes', async (request) => {
    const auth = await requireAuth(request);
    const query = z.object({ after: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(request.query);
    return service.pull(auth, query.after, query.limit);
  });
};
