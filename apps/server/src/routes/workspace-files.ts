/**
 * 工作区文件树与源文件只读路由。
 *
 * 目录基准只取会话记录的 workspace.cwd，不接受请求参数指定任意根目录。
 */

import type { FastifyInstance } from 'fastify';
import { ArcherError, type Archer } from '@archer/contracts';
import { openWorkspaceDownload, readWorkspaceFile, readWorkspaceTree } from '../workspace-files.js';
import type { AuthHook } from '../auth.js';

export interface WorkspaceFilesRoutesOptions {
  archer: Archer;
  auth: AuthHook;
}

export function registerWorkspaceFilesRoute(
  app: FastifyInstance,
  options: WorkspaceFilesRoutesOptions,
): void {
  app.get('/api/agents/:agentId/workspace/tree', { preHandler: options.auth }, async (request) => {
    const { agentId } = request.params as { agentId: string };
    const agent = await options.archer.agents.get(agentId);
    if (!agent) throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
    const state = await agent.getState();
    return readWorkspaceTree(state.workspace?.cwd);
  });

  app.get('/api/agents/:agentId/workspace/file', { preHandler: options.auth }, async (request) => {
    const { agentId } = request.params as { agentId: string };
    const agent = await options.archer.agents.get(agentId);
    if (!agent) throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
    const state = await agent.getState();
    const query = request.query as { path?: string };
    if (!query.path) {
      throw new ArcherError('INVALID_ARGUMENT', '缺少文件路径参数 path');
    }
    return readWorkspaceFile(state.workspace?.cwd, query.path);
  });

  app.get(
    '/api/agents/:agentId/workspace/download',
    { preHandler: options.auth, exposeHeadRoute: false },
    async (request, reply) => {
      const { agentId } = request.params as { agentId: string };
      const agent = await options.archer.agents.get(agentId);
      if (!agent) throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
      const { path } = request.query as { path?: unknown };
      if (typeof path !== 'string') {
        throw new ArcherError('INVALID_ARGUMENT', '缺少有效的文件路径参数 path');
      }
      const state = await agent.getState();
      const download = await openWorkspaceDownload(state.workspace?.cwd, path);
      // 附件响应始终按字节下载，并用 UTF-8 文件名保留中文及空格。
      const filename = encodeURIComponent(download.filename).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      return reply
        .header('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type('application/octet-stream')
        .send(download.stream);
    },
  );
}
