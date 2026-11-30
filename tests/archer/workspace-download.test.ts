/** 用真实会话和 HTTP 路由核对下载字节、工作区归属和鉴权。 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ArcherClient } from '@archer/client';
import { createArcher } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';
import { buildServer } from '../../apps/server/src/app.js';
import { testCamp } from '../helpers/application';

it('下载指定目录的原始文件，拒绝无权限及工作区外的文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archer-workspace-download-'));
  const workspace = join(root, 'workspace');
  const path = '成果/演示 稿.pptx';
  const answer = '[下载 PPT](workspace:/成果/演示%20稿.pptx)';
  const bytes = Buffer.alloc(600 * 1024, 0xd4);
  bytes[0] = 0;
  const camp = testCamp({
    journal: new MemoryAgentJournal(),
    inference: { infer: async () => ({ content: answer }) },
  });
  const archer = createArcher({ camp });
  const server = await buildServer({ archer, token: 'admin' });
  try {
    await mkdir(join(workspace, '成果'), { recursive: true });
    await writeFile(join(workspace, path), bytes);
    await writeFile(join(root, '外部.pptx'), 'outside');
    await symlink(join(root, '外部.pptx'), join(workspace, '链接.pptx'));
    await archer.start();
    const agent = await archer.agents.create({
      id: 'downloads',
      instructions: 'Help with files.',
      workspace: { cwd: workspace, access: 'read' },
    });
    await agent.prompt('请把 PPT 保存在成果目录。');
    expect((await agent.getState()).messages).toContainEqual({ role: 'assistant', content: answer });
    const url = (file: string) =>
      `/api/agents/${agent.id}/workspace/download?${new URLSearchParams({ path: file })}`;
    const headers = { authorization: 'Bearer admin' };
    const client = new ArcherClient({
      baseUrl: 'http://archer.test',
      token: 'admin',
      fetchImpl: async (input, init) => {
        const target = new URL(String(input));
        const response = await server.inject({
          method: 'GET',
          url: `${target.pathname}${target.search}`,
          headers: Object.fromEntries(new Headers(init?.headers)),
        });
        return new Response(new Uint8Array(response.rawPayload), {
          status: response.statusCode,
          headers: { 'content-type': String(response.headers['content-type']) },
        });
      },
    });

    const download = await client.downloadWorkspaceFile(agent.id, path);
    expect(download.type).toBe('application/octet-stream');
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
    const response = await server.inject({ url: url(path), headers });
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('演示 稿.pptx')}`,
    );
    expect((await server.inject({ url: url(path) })).statusCode).toBe(401);
    for (const invalid of ['../外部.pptx', join(root, '外部.pptx'), '链接.pptx', '成果']) {
      expect((await server.inject({ url: url(invalid), headers })).statusCode).toBe(400);
    }
    // 同一条历史引用按路径读取当前文件，避免误承诺快照。
    await writeFile(join(workspace, path), '更新后');
    expect(await (await client.downloadWorkspaceFile(agent.id, path)).text()).toBe('更新后');
    await rm(join(workspace, path));
    await expect(client.downloadWorkspaceFile(agent.id, path)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  } finally {
    await server.close();
    await archer.stop();
    await rm(root, { recursive: true, force: true });
  }
});
