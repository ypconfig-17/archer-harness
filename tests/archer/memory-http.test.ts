/** 人工管理和模型共用同一记忆 Provider；宿主写入不补造 Agent Effect。 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createArcher } from '@archer/runtime';
import { ArcherClient } from '@archer/client';
import { workspaceMemoryProvider } from '@archer/memory';
import { testCamp } from '../helpers/application';
import { buildServer } from '../../apps/server/src/app';

it('管理接口鉴权、项目隔离、来源与幂等，重启共享记忆不会重放 Agent 写入', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-memory-http-'));
  const project = join(directory, 'project');
  await mkdir(project);
  const start = async () => {
    const archer = createArcher({
      camp: testCamp({
        builtins: false,
        providers: [
          workspaceMemoryProvider({ directory: join(directory, 'memory'), namespace: 'test' }),
        ],
      }),
    });
    await archer.start();
    const server = await buildServer({ archer, token: 'admin', memoryProviderId: 'memory' });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    return { archer, server, client: new ArcherClient({ baseUrl: address, token: 'admin' }) };
  };
  let running = await start();
  try {
    await running.archer.agents.create({
      id: 'project',
      instructions: 'Help.',
      workspace: { cwd: project, access: 'read' },
    });
    await running.archer.agents.create({ id: 'daily', instructions: 'Help.' });
    const before = await (await running.archer.agents.get('project'))!.events();
    const input = { id: 'stable-id', content: '项目采用 pnpm。', tags: ['tooling'] };
    expect(
      (
        await running.server.inject({
          method: 'POST',
          url: '/api/agents/project/memory',
          payload: { ...input, scope: 'project' },
        })
      ).statusCode,
    ).toBe(401);
    expect(await running.client.rememberMemory('project', 'project', input)).toMatchObject({
      created: true,
      trace: { origins: [{ type: 'agent', agentId: 'project' }] },
    });
    expect(await running.client.rememberMemory('project', 'project', input)).toMatchObject({
      created: false,
    });
    expect((await (await running.archer.agents.get('project'))!.events()).length).toBe(
      before.length,
    );
    expect(await running.client.recallMemory('project', 'project', 'pnpm')).toMatchObject({
      total: 1,
      matches: [{ origins: [{ type: 'agent', agentId: 'project' }] }],
    });
    await expect(running.client.recallMemory('daily', 'project')).rejects.toMatchObject({
      status: 400,
    });
    await running.client.rememberMemory('daily', 'personal', { ...input, id: 'personal' });
    expect(await running.client.readMemory('project', 'personal', 'personal')).toMatchObject({
      trace: { origins: [{ type: 'agent', agentId: 'daily' }] },
    });
    await expect(
      running.client.rememberMemory('project', 'project', { ...input, content: 'Conflict' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (
        await running.server.inject({
          method: 'GET',
          url: '/api/agents/project/memory?scope=project&namespace=other',
          headers: { authorization: 'Bearer admin' },
        })
      ).statusCode,
    ).toBe(400);
    await running.server.close();
    await running.archer.stop();
    running = await start();
    await running.archer.agents.create({
      id: 'project',
      instructions: 'Help.',
      workspace: { cwd: project, access: 'read' },
    });
    expect(await running.client.readMemory('project', 'project', 'stable-id')).toMatchObject({
      trace: { content: input.content },
    });
  } finally {
    await running.server.close();
    await running.archer.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
