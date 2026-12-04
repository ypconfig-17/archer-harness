/** 模型显式记忆调用沿用标准 CALL；恢复只复用已确认结果，不重写共享记忆。 */
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCamp, provider, offer, INFERENCE } from '@archer/camp';
import { createArcher } from '@archer/runtime';
import { journalProvider } from '@archer/storage';
import { workspaceMemoryProvider } from '@archer/memory';

it('模型可按需保存和检索，恢复 Agent 不追加共享数据', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archer-memory-call-'));
  const memory = join(directory, 'memory');
  let requests = 0;
  const start = async () => {
    const camp = await createCamp({
      providers: [
        journalProvider(join(directory, 'agents')),
        workspaceMemoryProvider({ directory: memory, namespace: 'test' }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                requests += 1;
                expect(effect.tools?.map((tool) => tool.name)).toEqual(
                  expect.arrayContaining(['memory_remember', 'memory_recall', 'memory_get']),
                );
                if (requests === 1)
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'save',
                        name: 'memory_remember',
                        input: {
                          scope: 'personal',
                          id: 'language',
                          content: 'Answer in Chinese.',
                          origins: [{ type: 'user', label: 'user-request' }],
                        },
                      },
                    ],
                  };
                if (requests === 2)
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'search',
                        name: 'memory_recall',
                        input: { scope: 'personal', query: 'Chinese' },
                      },
                    ],
                  };
                expect(
                  effect.messages.filter((message) => message.role === 'tool').at(-1)?.content,
                ).toContain('Answer in Chinese.');
                return { content: '已保存并检索。' };
              },
            },
          ),
        }),
      ],
    });
    const app = createArcher({ camp });
    await app.start();
    return { app, camp };
  };
  let running = await start();
  try {
    const agent = await running.app.agents.create({ id: 'remember', instructions: 'Help.' });
    await agent.prompt('请记住我需要中文回答，然后检索确认。');
    expect((await agent.getState()).messages.at(-1)?.content).toBe('已保存并检索。');
    const readMemory = async () => {
      const files = await readdir(memory);
      return Promise.all(files.map((file) => readFile(join(memory, file), 'utf8')));
    };
    const before = await readMemory();
    await running.app.stop();
    await running.camp.close();
    running = await start();
    expect(
      (await (await running.app.agents.get('remember'))!.getState()).messages.at(-1)?.content,
    ).toBe('已保存并检索。');
    expect(requests).toBe(3);
    expect(await readMemory()).toEqual(before);
  } finally {
    await running.app.stop();
    await running.camp.close();
    await rm(directory, { recursive: true, force: true });
  }
});
