/** 宿主记忆管理复用 Camp Tool；项目坐标只取已提交的会话工作区。 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ArcherError,
  MemoryForgetSchema,
  MemoryIdSchema,
  MemoryKindSchema,
  MemoryRememberSchema,
  MemoryReviseSchema,
  MemoryScopeSchema,
  type Archer,
  type JsonObject,
} from '@archer/contracts';
import { TOOL } from '@archer/camp';
import type { AuthHook } from '../auth.js';

export function registerMemoryRoutes(
  app: FastifyInstance,
  options: {
    archer: Archer;
    auth: AuthHook;
    providerId?: string;
  },
): void {
  const scopeQuery = z.strictObject({
    scope: MemoryScopeSchema,
    query: z.string().max(512).optional(),
    kind: MemoryKindSchema.optional(),
    includeInvalidated: z.coerce.boolean().optional(),
    includeFaded: z.coerce.boolean().optional(),
    limit: z.coerce.number().int().min(1).max(20).optional(),
  });
  const invoke = async (agentId: string, capabilityId: string, input: JsonObject) => {
    if (!options.providerId)
      throw new ArcherError('CAPABILITY_UNAVAILABLE', '当前宿主未启用记忆管理。');
    const agent = await options.archer.agents.get(agentId);
    if (!agent) throw new ArcherError('NOT_FOUND', '会话不存在。');
    const state = await agent.getState();
    const camp = options.archer.camp;
    const entry = camp
      .list(TOOL)
      .find(
        (item) =>
          item.ref.providerId === options.providerId && item.ref.capabilityId === capabilityId,
      );
    if (!entry) throw new ArcherError('CAPABILITY_UNAVAILABLE', '记忆能力不可用。');
    const release = camp.acquire();
    try {
      // 人工保存维护共享记忆自己的事实；不能伪装为 Agent CALL 或回放会话来重建。
      return await camp.resolve(entry.ref, TOOL).implementation.invoke(input, {
        signal: camp.signal,
        ...(state.workspace ? { workspace: state.workspace } : {}),
      });
    } finally {
      release();
    }
  };
  app.get('/api/agents/:agentId/memory', { preHandler: options.auth }, async (request) => {
    const { agentId } = z.object({ agentId: z.string() }).parse(request.params);
    const input = scopeQuery.parse(request.query);
    return invoke(agentId, 'recall', input);
  });
  app.get('/api/agents/:agentId/memory/:entryId', { preHandler: options.auth }, async (request) => {
    const { agentId, entryId } = z
      .object({ agentId: z.string(), entryId: MemoryIdSchema })
      .parse(request.params);
    const { scope } = z.strictObject({ scope: MemoryScopeSchema }).parse(request.query);
    return invoke(agentId, 'get', { scope, id: entryId });
  });
  app.post('/api/agents/:agentId/memory', { preHandler: options.auth }, async (request) => {
    const { agentId } = z.object({ agentId: z.string() }).parse(request.params);
    const input = MemoryRememberSchema.omit({ origins: true })
      .extend({ scope: MemoryScopeSchema })
      .parse(request.body);
    return invoke(agentId, 'remember', {
      ...input,
      origins: [{ type: 'agent', agentId }],
    });
  });
  app.patch(
    '/api/agents/:agentId/memory/:entryId',
    { preHandler: options.auth },
    async (request) => {
      const { agentId, entryId } = z
        .object({ agentId: z.string(), entryId: MemoryIdSchema })
        .parse(request.params);
      const input = MemoryReviseSchema.omit({ id: true, origins: true })
        .extend({ scope: MemoryScopeSchema })
        .parse(request.body);
      return invoke(agentId, 'revise', { ...input, id: entryId });
    },
  );
  app.post(
    '/api/agents/:agentId/memory/:entryId/forget',
    { preHandler: options.auth },
    async (request) => {
      const { agentId, entryId } = z
        .object({ agentId: z.string(), entryId: MemoryIdSchema })
        .parse(request.params);
      const input = MemoryForgetSchema.omit({ id: true })
        .extend({ scope: MemoryScopeSchema })
        .parse(request.body);
      return invoke(agentId, 'forget', { ...input, id: entryId });
    },
  );
}
