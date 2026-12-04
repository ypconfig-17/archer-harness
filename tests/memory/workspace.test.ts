/** 同一 Provider 的能力集合固定，记忆数据按显式作用域和会话 cwd 隔离。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCamp, TOOL } from '@archer/camp';
import { workspaceMemoryProvider } from '@archer/memory';
import type { JsonObject, Workspace } from '@archer/contracts';

it('个人跨项目共享，项目只按固定 cwd 隔离，重启后仍可读且重复保存幂等', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-scoped-memory-'));
  const create = () =>
    createCamp({ providers: [workspaceMemoryProvider({ directory, namespace: 'test' })] });
  let camp = await create();
  const workspace = (cwd: string): Workspace => ({ cwd, access: 'read' });
  const invoke = async (name: string, input: JsonObject, cwd?: string): Promise<any> => {
    const ref = camp.list(TOOL).find((item) => item.ref.capabilityId === name)!.ref;
    return camp
      .resolve(ref, TOOL)
      .implementation.invoke(input, {
        signal: camp.signal,
        ...(cwd ? { workspace: workspace(cwd) } : {}),
      });
  };
  try {
    const input = { id: 'language', content: 'Use Chinese.', tags: [] };
    await invoke('remember', { ...input, scope: 'personal' }, '/project-a');
    await invoke(
      'remember',
      { ...input, content: 'Project A only.', scope: 'project' },
      '/project-a',
    );
    expect(await invoke('get', { id: 'language', scope: 'personal' }, '/project-b')).toMatchObject({
      trace: { content: 'Use Chinese.' },
    });
    expect(await invoke('get', { id: 'language', scope: 'project' }, '/project-b')).toMatchObject({
      trace: null,
    });
    await expect(invoke('get', { id: 'language', scope: 'project' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(invoke('get', { id: 'language' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      invoke('recall', { scope: 'project', namespace: '/project-a' }, '/project-b'),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await camp.close();
    camp = await create();
    expect(await invoke('get', { id: 'language', scope: 'project' }, '/project-a')).toMatchObject({
      trace: { content: 'Project A only.' },
    });
    expect(await invoke('remember', { ...input, scope: 'personal' })).toMatchObject({
      created: false,
    });
    await expect(
      invoke('remember', { ...input, scope: 'personal', content: 'Different' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  } finally {
    await camp.close();
    await rm(directory, { recursive: true, force: true });
  }
});
