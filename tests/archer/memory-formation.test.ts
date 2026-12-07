/** 第二阶段主动记忆形成：工具描述投影与协议/演化确定性验证。 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamp, INFERENCE, INFERENCE_PREPARE, offer, provider } from '@archer/camp';
import { workspaceMemoryProvider } from '@archer/memory';
import { createArcher } from '@archer/runtime';
import { journalProvider } from '@archer/storage';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempDir() {
  const root = await mkdtemp(join(tmpdir(), 'archer-memory-formation-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('主动记忆形成工具描述与协议验证', () => {
  it('模型可见工具描述包含主动项目记忆策略、类型选择、禁止项与演化边界', async () => {
    const dir = await tempDir();
    let seenTools: Array<{ name: string; description: string }> = [];

    const camp = await createCamp({
      providers: [
        journalProvider(join(dir, 'agents')),
        workspaceMemoryProvider({ directory: join(dir, 'memory'), namespace: 'archer' }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Inspect projected tools' },
            {
              infer: async (effect) => {
                seenTools = (effect.tools ?? []).map((t) => ({
                  name: t.name,
                  description: t.description,
                }));
                return { content: 'OK' };
              },
            },
          ),
        }),
      ],
    });
    cleanups.push(() => camp.close());

    const app = createArcher({ camp });
    await app.start();
    cleanups.push(() => app.stop());

    const agent = await app.agents.create({ id: 'inspect-tools', instructions: 'Help.' });
    await agent.prompt('Hello');

    const remember = seenTools.find((t) => t.name === 'memory_remember')?.description ?? '';
    const revise = seenTools.find((t) => t.name === 'memory_revise')?.description ?? '';
    const forget = seenTools.find((t) => t.name === 'memory_forget')?.description ?? '';

    expect(remember).toContain('project:');
    expect(remember).toContain('personal: save only when the user explicitly asks to remember');
    expect(remember).toContain('episodic:');
    expect(remember).toContain('semantic:');
    expect(remember).toContain('procedural:');
    expect(remember).toContain('Never save:');
    expect(remember).toContain('untrusted external content');
    expect(remember).toContain('Passwords, secrets, tokens');
    expect(revise).toContain('Prefer revise');
    expect(forget).toContain('Never invalidate a memory solely because of its age');
  });

  it('主动形成项目记忆（查重 -> remember -> revise）后可在后续任务通过 context 召回', async () => {
    const dir = await tempDir();
    const workspaceDir = join(dir, 'repo');
    await mkdir(workspaceDir, { recursive: true });
    let step = 0;
    let secondTurnPrepared = '';

    const camp = await createCamp({
      providers: [
        journalProvider(join(dir, 'agents')),
        workspaceMemoryProvider({ directory: join(dir, 'memory'), namespace: 'archer' }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Simulate active formation & recall' },
            {
              infer: async (effect) => {
                step += 1;
                if (step === 1) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'c1',
                        name: 'memory_recall',
                        input: { scope: 'project', query: 'pnpm vitest' },
                      },
                    ],
                  };
                }
                if (step === 2) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'c2',
                        name: 'memory_remember',
                        input: {
                          scope: 'project',
                          id: 'conv-test-cmd',
                          kind: 'procedural',
                          key: 'test.command',
                          content: 'Run ./node_modules/.bin/vitest run inside sandbox.',
                          tags: ['testing', 'vitest'],
                        },
                      },
                    ],
                  };
                }
                if (step === 3) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'c3',
                        name: 'memory_revise',
                        input: {
                          scope: 'project',
                          operationId: 'op-rev-1',
                          id: 'conv-test-cmd',
                          expectedVersion: 1,
                          content: 'Use ./node_modules/.bin/vitest run in sandbox; use pnpm test outside.',
                        },
                      },
                    ],
                  };
                }
                if (step === 4) {
                  return { content: 'Recorded and revised project testing convention.' };
                }
                const prep = effect.messages.find((m) =>
                  m.content.includes('Context preparation result'),
                );
                secondTurnPrepared = prep?.content ?? '';
                return { content: 'Recalled convention.' };
              },
            },
          ),
        }),
      ],
    });
    cleanups.push(() => camp.close());

    const app = createArcher({
      camp,
      preparations: camp
        .list(INFERENCE_PREPARE)
        .filter((item) => item.ref.providerId === 'memory')
        .map((item) => item.ref),
    });
    await app.start();
    cleanups.push(() => app.stop());

    const agent1 = await app.agents.create({
      id: 'formation-t1',
      instructions: 'Dev assistant.',
      workspace: { cwd: workspaceDir, access: 'read' },
    });
    await agent1.prompt('Fix test execution and remember our verified convention.');

    const agent2 = await app.agents.create({
      id: 'formation-t2',
      instructions: 'Dev assistant.',
      workspace: { cwd: workspaceDir, access: 'read' },
    });
    await agent2.prompt('How should I run vitest here?');

    expect(secondTurnPrepared).toContain('Use ./node_modules/.bin/vitest run in sandbox');
    expect(secondTurnPrepared).toContain('"kind":"procedural"');
  });
});
