/**
 * 工作区文件树与源文件只读路由。
 *
 * 目录基准只取会话记录的 workspace.cwd，不接受请求参数指定任意根目录。
 */

import type { FastifyInstance } from 'fastify';
import { ArcherError, type Archer } from '@archer/contracts';
import { readWorkspaceFile, readWorkspaceTree } from '../workspace-files.js';
import type { AuthHook } from '../auth.js';

export interface WorkspaceFilesRoutesOptions {
  archer: Archer;
  auth: AuthHook;
}

export function registerWorkspaceFilesRoute(
  app: FastifyInstance,
  options: WorkspaceFilesRoutesOptions,
): void {
  app.get(
    '/api/agents/:agentId/workspace/tree',
    { preHandler: options.auth },
    async (request) => {
      const { agentId } = request.params as { agentId: string };
      const agent = await options.archer.agents.get(agentId);
      if (!agent) throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
      const state = await agent.getState();
      return readWorkspaceTree(state.workspace?.cwd);
    },
  );

  app.get(
    '/api/agents/:agentId/workspace/file',
    { preHandler: options.auth },
    async (request) => {
      const { agentId } = request.params as { agentId: string };
      const agent = await options.archer.agents.get(agentId);
      if (!agent) throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
      const state = await agent.getState();
      const query = request.query as { path?: string };
      if (!query.path) {
        throw new ArcherError('INVALID_ARGUMENT', '缺少文件路径参数 path');
      }
      return readWorkspaceFile(state.workspace?.cwd, query.path);
    },
  );
}
