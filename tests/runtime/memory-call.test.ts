/** 记忆 CALL 的输入边界与真实持久化结果。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { INFERENCE, JOURNAL, TOOL, createCamp, offer, provider } from '@archer/camp';
import type { Archer, Camp, Inference, MemoryReadResult } from '@archer/contracts';
import { workspaceMemoryProvider } from '@archer/memory';
import { createArcher } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';

const tempDirs: string[] = [];
const apps: Archer[] = [];
const camps: Camp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0).reverse()) await app.stop();
  for (const camp of camps.splice(0).reverse()) await camp.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

it('memory:remember 暴露给模型的 inputSchema 绝不包含 cognitionToken', async () => {
  const memDir = await mkdtemp(path.join(tmpdir(), 'archer-mem-schema-'));
  tempDirs.push(memDir);
  const camp = await createCamp({
    providers: [workspaceMemoryProvider({ directory: memDir, namespace: 'archer' })],
  });
  camps.push(camp);
  const rememberTool = camp
    .list(TOOL)
    .find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'remember')!;
  expect(JSON.stringify(rememberTool.metadata.inputSchema)).not.toContain('cognitionToken');
  // 已移除内部注入入口；不能通过直接调用绕过公开输入 Schema 携带训练数据。
  await expect(
    camp.resolve(rememberTool.ref, TOOL).implementation.invoke(
      {
        id: 'injected-token',
        scope: 'personal',
        content: 'Reference',
        cognitionToken: 'experiment',
      },
      { signal: new AbortController().signal },
    ),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('记忆 CALL 保持原参数并实际持久化', async () => {
  const memDir = await mkdtemp(path.join(tmpdir(), 'archer-mem-skip-'));
  tempDirs.push(memDir);

  const journal = new MemoryAgentJournal();
  let callCount = 0;
  let toolResultContent = '';
  const inference: Inference = {
    infer: async (effect) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc-remember-1',
              name: 'memory_remember',
              input: {
                id: 'mem-skip-1',
                scope: 'personal',
                kind: 'semantic',
                content: 'Temporary noisy log.',
              },
            },
          ],
          stopReason: 'toolUse',
        };
      }
      toolResultContent = effect.messages.at(-1)?.content ?? '';
      return { content: 'Acknowledged.' };
    },
  };

  const camp = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal' }, journal),
      }),
      provider('inference', {
        model: offer(INFERENCE, { description: 'Inference' }, inference),
      }),
      workspaceMemoryProvider({ directory: memDir, namespace: 'archer' }),
    ],
  });
  camps.push(camp);

  const app = createArcher({ camp });
  apps.push(app);
  await app.start();

  const agent = await app.agents.create({ id: 'skip-agent', instructions: 'Save memories.' });
  await agent.prompt('Please remember this.');

  expect(toolResultContent).not.toContain('skipped');

  // 验证真实存储结果，不以模型最终回复作为写入成功的证据。
  const getTool = camp
    .list(TOOL)
    .find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'get')!;
  const readResult = (await camp.resolve(getTool.ref, TOOL).implementation.invoke(
    { id: 'mem-skip-1', scope: 'personal' },
    {
      signal: new AbortController().signal,
    },
  )) as unknown as MemoryReadResult;
  expect(readResult.trace?.content).toBe('Temporary noisy log.');
  expect(readResult.trace).not.toHaveProperty('cognitionToken');
});
