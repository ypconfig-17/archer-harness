/** memory:context 自动回忆集成测试：预算约束、多步推理不重复积累、无额外 LLM 或持久化写入。 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamp, INFERENCE, INFERENCE_PREPARE, offer, provider, TOOL } from '@archer/camp';
import type { MemoryRecallResult } from '@archer/contracts';
import { workspaceMemoryProvider } from '@archer/memory';
import { createArcher } from '@archer/runtime';
import { journalProvider } from '@archer/storage';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempDir() {
  const root = await mkdtemp(join(tmpdir(), 'archer-auto-recall-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('memory:context 自动回忆与上下文预算', () => {
  it('8. 上下文准备遵守 maxChars 与 pinned 30% 预算约束', async () => {
    const dir = await tempDir();
    const camp = await createCamp({
      providers: [workspaceMemoryProvider({ directory: dir, namespace: 'budget' })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const context = camp.resolve(
      camp.list(INFERENCE_PREPARE).find((item) => item.ref.providerId === 'memory')!.ref,
      INFERENCE_PREPARE,
    ).implementation;

    // maxChars = 1000 => pinned 预算 300 字符；每条 pinned 约 200 字符，只能容纳 1 条 pinned
    await remember.invoke(
      {
        scope: 'personal',
        id: 'pin-1',
        pinned: true,
        content: `Pinned core alpha ${'A'.repeat(180)}`,
      },
      { signal: camp.signal },
    );
    await remember.invoke(
      {
        scope: 'personal',
        id: 'pin-2',
        pinned: true,
        content: `Pinned core beta ${'B'.repeat(180)}`,
      },
      { signal: camp.signal },
    );
    await remember.invoke(
      {
        scope: 'personal',
        id: 'norm-1',
        pinned: false,
        content: `Normal memory about deployment budget ${'C'.repeat(200)}`,
      },
      { signal: camp.signal },
    );

    const prepared = (await context.prepare(
      { scope: 'personal', query: 'deployment budget', maxChars: 1000, limit: 10 },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    const pinnedMatches = prepared.matches.filter((m) => m.pinned);
    expect(pinnedMatches).toHaveLength(1);
    expect(prepared.matches.some((m) => m.id === 'norm-1')).toBe(true);
    expect(prepared.truncated).toBe(true);
    const totalExcerptChars = prepared.matches.reduce((sum, m) => sum + m.excerpt.length, 0);
    expect(totalExcerptChars).toBeLessThanOrEqual(1000);
  });

  it('9 & 10. 多次推理不重复积累准备结果，且不增加额外 LLM 请求或记忆持久化写入', async () => {
    const dir = await tempDir();
    const memoryDir = join(dir, 'memory');
    const seenRefCounts: number[] = [];
    let inferCalls = 0;

    const camp = await createCamp({
      providers: [
        journalProvider(join(dir, 'agents')),
        workspaceMemoryProvider({ directory: memoryDir, namespace: 'archer' }),
        provider('echo', {
          ping: offer(
            TOOL,
            {
              description: 'Echo tool for multi-step turn.',
              inputSchema: { type: 'object', additionalProperties: false, properties: {} },
              execution: 'read',
            },
            { invoke: async () => ({ ok: true }) },
          ),
        }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Mock model' },
            {
              infer: async (effect) => {
                inferCalls += 1;
                const prepMessages = effect.messages.filter((m) =>
                  m.content.includes('Context preparation result'),
                );
                seenRefCounts.push(prepMessages.length);
                expect(prepMessages[0]?.content).toContain('Use concise Chinese answers.');

                // 第 1 步触发一次工具调用（同 Turn 多步 INFER），第 2 步与第 2 个 Turn 直接完成
                if (inferCalls === 1) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [{ id: 'tc-1', name: 'echo_ping', input: {} }],
                  };
                }
                return { content: `Done-${inferCalls}` };
              },
            },
          ),
        }),
      ],
    });
    cleanups.push(() => camp.close());

    // 预先写入一条 personal 记忆，并记录写入后的 JSONL 快照
    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    await remember.invoke(
      {
        scope: 'personal',
        id: 'pref-lang',
        kind: 'semantic',
        content: 'Use concise Chinese answers.',
      },
      { signal: camp.signal },
    );

    const readMemoryFiles = async () => {
      const files = await readdir(memoryDir);
      return Promise.all(files.sort().map((file) => readFile(join(memoryDir, file), 'utf8')));
    };
    const jsonlBefore = await readMemoryFiles();

    const app = createArcher({
      camp,
      preparations: camp
        .list(INFERENCE_PREPARE)
        .filter((item) => item.ref.providerId === 'memory')
        .map((item) => item.ref),
    });
    await app.start();
    cleanups.push(() => app.stop());

    const agent = await app.agents.create({ id: 'auto-recall', instructions: 'Be helpful.' });
    // Turn 1（包含 2 次 INFER：工具调用前 + 工具调用后）
    await agent.prompt('Please give concise Chinese answers.');
    // Turn 2（第 3 次 INFER）
    await agent.prompt('Continue with concise Chinese answers.');

    // 每次 INFER 只看到 1 条准备注入，不会跨步或跨轮积累
    expect(seenRefCounts).toEqual([1, 1, 1]);
    // 不增加额外 LLM 请求：Turn 1 2 次 + Turn 2 1 次 = 3 次
    expect(inferCalls).toBe(3);

    // 持久化会话历史中不包含准备注入消息
    const state = await agent.getState();
    expect(
      state.messages.some((m) => m.content.includes('Context preparation result')),
    ).toBe(false);

    // 自动回忆不产生任何记忆 JSONL 持久化写入
    expect(await readMemoryFiles()).toEqual(jsonlBefore);
  });

  it('11. 有效工作区下同时召回 personal 与当前 project（共享单份预算与项目隔离），无工作区退化为 personal', async () => {
    const dir = await tempDir();
    const camp = await createCamp({
      providers: [workspaceMemoryProvider({ directory: dir, namespace: 'archer' })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const context = camp.resolve(
      camp.list(INFERENCE_PREPARE).find((item) => item.ref.providerId === 'memory')!.ref,
      INFERENCE_PREPARE,
    ).implementation;

    const wsA = { cwd: join(dir, 'project-a'), access: 'read' as const };
    const wsB = { cwd: join(dir, 'project-b'), access: 'read' as const };

    await remember.invoke(
      { scope: 'personal', id: 'shared-id', content: 'Personal preference for gateway timeouts.' },
      { signal: camp.signal },
    );
    await remember.invoke(
      { scope: 'project', id: 'shared-id', content: 'Project A gateway timeout is 30s.' },
      { signal: camp.signal, workspace: wsA },
    );
    await remember.invoke(
      { scope: 'project', id: 'b-only', content: 'Project B gateway timeout is 90s.' },
      { signal: camp.signal, workspace: wsB },
    );

    // 有效工作区 A：同时召回 project-a 与 personal，不混入 project-b，且同 id 在不同作用域不互相覆盖
    const startedAt = performance.now();
    const withWsA = (await context.prepare(
      { query: 'gateway timeout', limit: 4, maxChars: 1200 },
      { signal: camp.signal, workspace: wsA },
    )) as MemoryRecallResult;
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
    expect(withWsA.matches.map((m) => m.excerpt)).toEqual([
      'Project A gateway timeout is 30s.',
      'Personal preference for gateway timeouts.',
    ]);
    expect(withWsA.matches.some((m) => m.excerpt.includes('Project B'))).toBe(false);

    // 共享单份预算：limit=1 时总条数上限仍为 1（不翻倍）
    const tightLimit = (await context.prepare(
      { query: 'gateway timeout', limit: 1, maxChars: 1200 },
      { signal: camp.signal, workspace: wsA },
    )) as MemoryRecallResult;
    expect(tightLimit.matches).toHaveLength(1);
    expect(tightLimit.truncated).toBe(true);

    // 无工作区：退化为仅召回 personal
    const withoutWs = (await context.prepare(
      { query: 'gateway timeout', limit: 4, maxChars: 1200 },
      { signal: camp.signal },
    )) as MemoryRecallResult;
    expect(withoutWs.matches.map((m) => m.excerpt)).toEqual([
      'Personal preference for gateway timeouts.',
    ]);

    // 空查询：不注入非 pinned 记忆
    const emptyQuery = (await context.prepare(
      { query: '   ', limit: 4, maxChars: 1200 },
      { signal: camp.signal, workspace: wsA },
    )) as MemoryRecallResult;
    expect(emptyQuery.matches).toHaveLength(0);
  });
});
