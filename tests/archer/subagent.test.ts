/** Phase 3 统一 Subagent 执行路径集成测试。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OperationRejected,
  type AgentDraft,
  type Archer,
  type Inference,
  type OperationContext,
} from '@archer/contracts';
import { createCamp, offer, provider, skill, tool, INFERENCE, JOURNAL, TOOL } from '@archer/camp';
import { createArcher, createSubagentProvider } from '@archer/runtime';
import { createPiInference } from '@archer/inference-pi';
import { MemoryAgentJournal } from '@archer/storage';
import { authorizeEffect } from '../../packages/handler/src/call/authorization.js';

const running: Archer[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

describe('Phase 3 统一 Subagent 执行路径', () => {
  it('父子共用同一 ArcherEngine 与持久化 Journal，子 Agent 权限不越过父级且按 Turn 精准读取统计', async () => {
    const sharedJournal = new MemoryAgentJournal();
    const seenChildTools: string[][] = [];

    const inference: Inference = {
      infer: async (effect) => {
        const toolNames = (effect.tools ?? []).map((t) => t.name);
        if (toolNames.includes('subagent_delegate')) {
          const toolMsg = effect.messages.find((m) => m.role === 'tool');
          if (toolMsg) {
            return { content: `Parent got: ${toolMsg.content}` };
          }
          return {
            content: '',
            stopReason: 'toolUse',
            provider: 'ai',
            model: 'parent-model',
            toolCalls: [
              {
                id: 'del-1',
                name: 'subagent_delegate',
                input: { tasks: [{ title: '检查配置', task: 'Inspect config' }] },
              },
            ],
          };
        }

        seenChildTools.push(toolNames);
        const toolMsg = effect.messages.find((m) => m.role === 'tool');
        if (toolMsg) {
          return {
            content: `Child summary: ${toolMsg.content}`,
            usage: { promptTokens: 20, completionTokens: 5 },
          };
        }
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: 'c-read', name: 'fs_read', input: { path: 'package.json' } }],
          usage: { promptTokens: 10, completionTokens: 3 },
        };
      },
    };

    const camp = await createCamp({
      providers: [
        provider('fs', {
          read: tool({
            description: 'Read.',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
            execution: 'read',
            invoke: async (input) => `contents of ${(input as { path: string }).path}`,
          }),
          write: tool({
            description: 'Write.',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
            execution: 'write',
            invoke: async () => 'should-not-run',
          }),
        }),
        provider('guide', {
          review: skill({
            name: 'secret-skill',
            description: 'Secret.',
            load: async () => ({ content: 'secret' }),
          }),
        }),
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Shared journal' }, sharedJournal),
        }),
        provider('ai', {
          model: offer(INFERENCE, { description: 'Model' }, inference),
        }),
        createSubagentProvider({
          id: 'subagent',
          scope: { readOnlyTools: true },
        }),
      ],
    });

    const app: Archer = createArcher({ camp });
    running.push(app);
    await app.start();

    // 父 Agent 本身屏蔽了 guide 技能，子 Agent 不得通过全局 AgentManager 重新获得 guide 技能
    const parent = await app.agents.create({
      id: 'parent',
      instructions: 'Coordinate.',
      scope: { allowProviders: ['ai', 'fs', 'subagent'], hideSkills: true },
    });
    await parent.prompt('Please inspect package.json via subagent');

    expect(seenChildTools.length).toBeGreaterThanOrEqual(1);
    for (const tools of seenChildTools) {
      expect(tools).toEqual(['fs_read']);
    }

    const parentState = await parent.getState();
    expect(parentState.messages.at(-1)?.content).toContain('Child summary:');

    const completed = (await parent.events()).flatMap((event) => {
      const fact = event.fact.event;
      return fact.type === 'effect.completed' && fact.data.effectType === 'CALL'
        ? [
            fact.data.result.value as {
              results: Array<{ agentId: string; turnId: string; status: string; stats: unknown }>;
            },
          ]
        : [];
    });
    expect(completed).toHaveLength(1);
    const firstResult = completed[0]!.results[0]!;
    const childId = firstResult.agentId;
    expect(childId).toMatch(/^sub-/);
    expect(firstResult.status).toBe('completed');
    expect(firstResult.stats).toEqual({
      status: 'completed',
      stopReason: 'respond',
      durationMs: expect.any(Number),
      inferenceSteps: 2,
      inferenceRequests: 2,
      toolCalls: 1,
      usage: { reportedRequests: 2, unknownRequests: 0, promptTokens: 30, completionTokens: 8 },
    });

    // 同一个共享 Journal 按 agentId 隔离存储父子历史
    const ids = await sharedJournal.ids();
    expect(ids).toEqual(expect.arrayContaining(['parent', childId]));

    // 验证子 Agent 记录的输入来源为 agent 协作来源；跨实例恢复另由边界测试验证。
    const child = await app.agents.get(childId);
    expect(child).not.toBeNull();
    const childState = await child!.getState();
    expect(childState.scope?.hideSkills).toBe(true);
    expect(childState.scope?.readOnlyTools).toBe(true);
    expect(
      childState.messages.some((m) => m.content.includes('not direct user authorization')),
    ).toBe(true);

    await app.stop();
    await camp.close();
  });

  it('父模型路由正确继承（不回退到 402 默认服务），且同一委托身份重入幂等', async () => {
    const sharedJournal = new MemoryAgentJournal();
    let fundedRequests = 0;

    const pi = createPiInference(
      {
        defaultProvider: 'broke',
        providers: {
          broke: {
            api: 'openai-completions',
            baseURL: 'https://broke.example.test/v1',
            apiKeyEnv: 'BROKE_KEY',
            defaultModel: 'broke-model',
            models: [{ id: 'broke-model', name: 'Broke', contextWindow: 8192, maxTokens: 1024 }],
          },
          funded: {
            api: 'openai-completions',
            baseURL: 'https://funded.example.test/v1',
            apiKeyEnv: 'FUNDED_KEY',
            defaultModel: 'funded-model',
            models: [{ id: 'funded-model', name: 'Funded', contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      },
      {
        env: { BROKE_KEY: 'sk-broke', FUNDED_KEY: 'sk-funded' },
        fetch: async (url, init) => {
          const target = String(url);
          if (target.includes('broke.example.test')) {
            return new Response(
              JSON.stringify({ error: { message: '402 Insufficient Balance' } }),
              { status: 402, headers: { 'content-type': 'application/json' } },
            );
          }
          fundedRequests += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            tools?: Array<{ function?: { name?: string } }>;
            messages?: Array<{ role?: string; content?: string }>;
          };
          const isParent = (body.messages ?? []).some(
            (m) => m.role === 'user' && m.content === 'Delegate check',
          );
          const hasToolResult = (body.messages ?? []).some((m) => m.role === 'tool');
          const sse = (chunks: unknown[]) =>
            new Response(
              chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          if (isParent && !hasToolResult) {
            return sse([
              {
                id: 'chatcmpl-1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'funded-model',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-sub-1',
                          type: 'function',
                          function: {
                            name: 'subagent_delegate',
                            arguments: JSON.stringify({
                              tasks: [{ title: '检查状态', task: 'Check status' }],
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              },
            ]);
          }
          return sse([
            {
              id: 'chatcmpl-2',
              object: 'chat.completion.chunk',
              created: 2,
              model: 'funded-model',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: isParent ? 'Parent ok' : 'Child ok' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
            },
          ]);
        },
      },
    );

    const camp = await createCamp({
      providers: [
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, sharedJournal),
        }),
        provider('ai', { model: offer(INFERENCE, { description: 'Pi Model' }, pi) }),
        createSubagentProvider(),
      ],
    });
    const app: Archer = createArcher({ camp });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({ id: 'p-402', instructions: 'Delegate.' });
    // 父 Turn 显式选择 funded 服务，子 Agent 必须继承而非回退到 broke 默认服务导致 402
    await parent.prompt('Delegate check', {
      inference: { provider: 'funded', model: 'funded-model' },
    });
    expect((await parent.getState()).messages.at(-1)?.content).toBe('Parent ok');
    expect(fundedRequests).toBe(3);

    // 验证同委托身份（effectId:0）重入幂等：用相同的 requestId 再次调用 delegate 不会重复推理
    const callEvent = (await parent.events()).find(
      (e) =>
        e.fact.scope === 'turn' &&
        e.fact.event.type === 'effect.created' &&
        e.fact.event.data.effect.type === 'CALL',
    );
    const effectId =
      callEvent?.fact.scope === 'turn' && callEvent.fact.event.type === 'effect.created'
        ? callEvent.fact.event.data.effectId
        : '';
    const delegated = await app.agents.delegate({
      parent: { agentId: parent.id, turnId: 'p-402:t1', effectId },
      requestId: `${effectId}:0`,
      input: 'Check status',
    });
    const child = (await app.agents.get(delegated.agentId))!;
    expect((await child.turns.result(delegated.turnId))?.output).toBe('Child ok');
    expect(fundedRequests).toBe(3);

    for (const [index, route] of [
      { provider: 'missing', model: 'funded-model' },
      { provider: 'funded', model: 'missing-model' },
    ].entries()) {
      // 已结束父 Turn 不能创建新任务；服务路由拒绝由单独的程序委托集成测试覆盖。
      await expect(
        app.agents.delegate({
          parent: { agentId: parent.id, turnId: 'p-402:t1' },
          requestId: `unavailable-${index}`,
          input: 'check',
          inference: route,
        }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    expect(fundedRequests).toBe(3);

    await app.stop();
    await camp.close();
  });

  it('缺失用量保持未知，达到步数上限保留失败原因与统计，且不阻塞父任务', async () => {
    let parentFinal = '';

    const camp = await createCamp({
      providers: [
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                if (effect.messages.some((m) => m.role === 'user' && m.content === 'Run')) {
                  const toolMsg = effect.messages.find((m) => m.role === 'tool');
                  if (toolMsg) {
                    parentFinal = toolMsg.content;
                    return { content: 'Handled failure' };
                  }
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'd-1',
                        name: 'subagent_delegate',
                        input: { tasks: [{ title: '长循环', task: 'Loop' }] },
                      },
                    ],
                  };
                }
                return { content: '' };
              },
            },
          ),
        }),
        createSubagentProvider(),
      ],
    });

    const app: Archer = createArcher({
      camp,
      execution: { defaultLimits: { maxInferenceSteps: 1 } },
    });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({
      id: 'p-steps',
      instructions: 'Delegate.',
      inference: { provider: 'ai', model: 'test-model' },
    });
    await parent.prompt('Run', { limits: { maxInferenceSteps: 8 } });
    expect(parentFinal).toContain('1');

    const completedEvent = (await parent.events()).find(
      (e) =>
        e.fact.scope === 'turn' &&
        e.fact.event.type === 'effect.completed' &&
        e.fact.event.data.effectType === 'CALL',
    );
    expect(
      completedEvent?.fact.scope === 'turn' &&
        completedEvent.fact.event.type === 'effect.completed',
    ).toBe(true);
    if (
      completedEvent?.fact.scope === 'turn' &&
      completedEvent.fact.event.type === 'effect.completed' &&
      completedEvent.fact.event.data.effectType === 'CALL'
    ) {
      expect(completedEvent.fact.event.data.result.value).toMatchObject({
        results: [
          {
            index: 0,
            status: 'failed',
            stats: {
              status: 'failed',
              inferenceSteps: 1,
              inferenceRequests: 1,
              usage: { reportedRequests: 0, unknownRequests: 1 },
            },
          },
        ],
      });
    }

    await app.stop();
    await camp.close();
  });

  it('取消真实父 Turn 会传播到子 Turn，待收束后父 Turn 才终结为取消', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    let aborted = false;

    const camp = await createCamp({
      providers: [
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect, signal) => {
                if (
                  effect.messages.some(
                    (m) => m.role === 'user' && m.content === 'Inspect via child',
                  )
                ) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'delegate',
                        name: 'subagent_delegate',
                        input: { tasks: [{ title: '检查目录', task: 'Inspect' }] },
                      },
                    ],
                  };
                }
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted = true;
                  },
                  { once: true },
                );
                entered();
                await finish;
                return { content: 'Late answer' };
              },
            },
          ),
        }),
        createSubagentProvider(),
      ],
    });
    const app: Archer = createArcher({ camp });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({
      id: 'cancel-parent',
      instructions: 'Coordinate.',
      inference: { provider: 'ai', model: 'test-model' },
    });
    try {
      const turn = await parent.send('Inspect via child');
      await started;
      await parent.abort();
      await vi.waitFor(() => expect(aborted).toBe(true));
      expect((await parent.turns.get(turn.turnId))?.status).toBe('cancelling');
      release();
      await expect(parent.wait(turn.turnId)).rejects.toMatchObject({ code: 'TURN_CANCELLED' });
      expect((await parent.getState()).messages.at(-1)?.content).not.toBe('Late answer');
    } finally {
      release();
      await app.stop();
      await camp.close();
    }
  });

  it('子任务触发挂起时立即中止防死锁，且 CALL_BATCH 拒绝包含 subagent_delegate', async () => {
    const camp = await createCamp({
      providers: [
        provider('human', {
          ask: tool({
            description: 'Ask human.',
            inputSchema: { type: 'object' },
            execution: 'read',
            interaction: 'human',
            invoke: async () => 'human-answer',
          }),
        }),
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                if (effect.messages[0]?.content.includes('Delegate.')) {
                  if (effect.messages.some((m) => m.role === 'tool')) {
                    return { content: 'Recovered from child error' };
                  }
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'd-h',
                        name: 'subagent_delegate',
                        input: { tasks: [{ title: '等待人工', task: 'Ask' }] },
                      },
                    ],
                  };
                }
                return {
                  content: '',
                  stopReason: 'toolUse',
                  toolCalls: [{ id: 'ask-1', name: 'human_ask', input: {} }],
                };
              },
            },
          ),
        }),
        createSubagentProvider({
          scope: { readOnlyTools: false },
        }),
      ],
    });
    const app: Archer = createArcher({ camp });
    running.push(app);
    await app.start();

    const delegateEntry = camp.list(TOOL).find((t) => t.ref.capabilityId === 'delegate')!;
    expect(delegateEntry.metadata.execution).toBe('write');
    // 验证 CALL_BATCH 明确拒绝 subagent_delegate
    const batchDecision = authorizeEffect(
      {
        type: 'CALL_BATCH',
        calls: [
          { target: delegateEntry.ref, input: { tasks: [{ title: '批量', task: 'Batch' }] } },
        ],
      },
      {
        agentId: 'p',
        turnId: 'p:t1',
        effectId: 'e1',
        inferenceHistory: [],
        effectRequests: [],
        compactions: [],
        executeInference: async () => {
          throw new Error('unused');
        },
        commitCompaction: async () => {
          throw new Error('unused');
        },
        signal: camp.signal,
        now: () => Date.now(),
        inference: camp.resolve(camp.list(INFERENCE)[0]!.ref, INFERENCE).implementation,
        prepare: async () => ({}),
        target: null,
        targetError: null,
        batchTargets: [
          {
            ref: delegateEntry.ref,
            metadata: delegateEntry.metadata,
            invoke: async () => ({}),
          },
        ],
        batchErrors: [null],
        isStopping: () => false,
      },
    );
    expect(batchDecision).toMatchObject({
      status: 'failed',
      error: { code: 'PERMISSION_DENIED' },
    });

    const parent = await app.agents.create({
      id: 'p-wait',
      instructions: 'Delegate.',
      inference: { provider: 'ai', model: 'test-model' },
    });
    await parent.prompt('Ask human via child');
    expect((await parent.getState()).messages.at(-1)?.content).toBe('Recovered from child error');
    // 必须由实际挂起事实触发处理，不能等到 maxWaitMs 到期才通过此测试。
    const completed = (await parent.events()).find(
      (event) =>
        event.fact.scope === 'turn' &&
        event.fact.event.type === 'effect.completed' &&
        event.fact.event.data.effectType === 'CALL',
    );
    expect(
      completed?.fact.scope === 'turn' &&
        completed.fact.event.type === 'effect.completed' &&
        completed.fact.event.data.effectType === 'CALL' &&
        completed.fact.event.data.result.value,
    ).toMatchObject({
      results: [{ index: 0, status: 'cancelled', stats: { status: 'cancelled' } }],
    });

    await app.stop();
    await camp.close();
  });

  it('批量 tasks 真正并发执行三个子 Agent（时间重叠），且部分失败不丢弃其他结果', async () => {
    let enteredCount = 0;
    let releaseBarrier!: () => void;
    const allThreeEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const intervals = new Map<string, { start: number; end: number }>();

    const camp = await createCamp({
      providers: [
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                const userText =
                  [...effect.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
                if (userText === 'Run 3 concurrent') {
                  const toolMsg = effect.messages.find((m) => m.role === 'tool');
                  if (toolMsg) {
                    return { content: `Parent collected: ${toolMsg.content}` };
                  }
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'batch-3',
                        name: 'subagent_delegate',
                        input: {
                          tasks: [
                            { title: '任务 A', task: 'Task-A' },
                            { title: '任务 B', task: 'Task-B' },
                            { title: '任务 C', task: 'Task-C' },
                          ],
                        },
                      },
                    ],
                  };
                }

                const taskName = userText.includes('Task-A')
                  ? 'Task-A'
                  : userText.includes('Task-B')
                    ? 'Task-B'
                    : userText.includes('Task-C')
                      ? 'Task-C'
                      : userText;
                // 三个子 Agent 必须同时进入 infer 才能放行屏障：若串行执行则会死锁超时
                const start = Date.now();
                enteredCount += 1;
                if (enteredCount === 3) releaseBarrier();
                await allThreeEntered;
                await new Promise((r) => setTimeout(r, 25));
                const end = Date.now();
                intervals.set(taskName, { start, end });

                if (taskName === 'Task-B') {
                  throw new Error('Task-B simulated failure');
                }
                return {
                  content: `Result for ${taskName}`,
                  usage: { promptTokens: 5, completionTokens: 3 },
                };
              },
            },
          ),
        }),
        createSubagentProvider(),
      ],
    });

    const app: Archer = createArcher({
      camp,
      execution: { maxDelegatedTurns: 4 },
    });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({
      id: 'p-concurrent-3',
      instructions: 'Coordinate.',
      inference: { provider: 'ai', model: 'test-model' },
    });
    await parent.prompt('Run 3 concurrent');

    expect(enteredCount).toBe(3);
    const a = intervals.get('Task-A')!;
    const b = intervals.get('Task-B')!;
    const c = intervals.get('Task-C')!;
    // 验证三者执行时间区间存在真实交集（max(start) < min(end)）
    const maxStart = Math.max(a.start, b.start, c.start);
    const minEnd = Math.min(a.end, b.end, c.end);
    expect(maxStart).toBeLessThan(minEnd);

    const completed = (await parent.events()).find(
      (e) =>
        e.fact.scope === 'turn' &&
        e.fact.event.type === 'effect.completed' &&
        e.fact.event.data.effectType === 'CALL',
    );
    expect(
      completed?.fact.scope === 'turn' &&
        completed.fact.event.type === 'effect.completed' &&
        completed.fact.event.data.effectType === 'CALL' &&
        completed.fact.event.data.result.value,
    ).toMatchObject({
      results: [
        { index: 0, status: 'completed', output: 'Result for Task-A' },
        { index: 1, status: 'failed' },
        { index: 2, status: 'completed', output: 'Result for Task-C' },
      ],
    });

    await app.stop();
    await camp.close();
  });

  it('部分任务提交失败时，已提交任务仍正常完成并收束，不遗留失控计算', async () => {
    const camp = await createCamp({
      providers: [
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
        }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                const userText =
                  [...effect.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
                if (userText === 'Submit 3 with cap 2') {
                  if (effect.messages.some((m) => m.role === 'tool')) {
                    return { content: 'Handled partial submit failure' };
                  }
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [
                      {
                        id: 'cap-3',
                        name: 'subagent_delegate',
                        input: {
                          tasks: [
                            { title: '任务一', task: 'T1' },
                            { title: '任务二', task: 'T2' },
                            { title: '任务三', task: 'T3' },
                          ],
                        },
                      },
                    ],
                  };
                }
                await new Promise((r) => setTimeout(r, 20));
                return { content: `Done ${userText}` };
              },
            },
          ),
        }),
        createSubagentProvider(),
      ],
    });

    // maxDelegatedTurns: 2 -> 前两个提交成功并发执行，第三个提交因额度拒绝
    const app: Archer = createArcher({
      camp,
      execution: { maxDelegatedTurns: 2 },
    });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({
      id: 'p-cap',
      instructions: 'Coordinate.',
      inference: { provider: 'ai', model: 'test-model' },
    });
    await parent.prompt('Submit 3 with cap 2');

    const completed = (await parent.events()).find(
      (e) =>
        e.fact.scope === 'turn' &&
        e.fact.event.type === 'effect.completed' &&
        e.fact.event.data.effectType === 'CALL',
    );
    expect(
      completed?.fact.scope === 'turn' &&
        completed.fact.event.type === 'effect.completed' &&
        completed.fact.event.data.effectType === 'CALL' &&
        completed.fact.event.data.result.value,
    ).toMatchObject({
      results: [
        { index: 0, status: 'completed', output: expect.stringContaining('T1') },
        { index: 1, status: 'completed', output: expect.stringContaining('T2') },
        { index: 2, status: 'failed' },
      ],
    });

    // 全部已提交子任务均已收束，引擎名额释放（只存在 2 个已创建子 Agent 且均非活跃）
    const children = await app.agents.list({ parent: { agentId: parent.id, turnId: 'p-cap:t1' } });
    expect(children).toHaveLength(2);
    expect(children.every((c) => c.activeTurnId === null)).toBe(true);

    await app.stop();
    await camp.close();
  });

  it('新调用要求 tasks[i].title 并指引一次性批量提交，恢复路径兼容缺少 title 的旧日志', async () => {
    const camp = await createCamp({ providers: [createSubagentProvider()] });
    const delegate = camp.resolve(
      camp.list(TOOL).find((entry) => entry.ref.capabilityId === 'delegate')!.ref,
      TOOL,
    );

    // Tool 描述要把「多个独立子任务放进同一次调用」讲清楚，避免模型分批串行委托。
    expect(delegate.metadata.description).toContain(
      'Submit all independent subtasks in a single call',
    );
    expect(delegate.metadata.description).toContain(
      'Do not split independent subtasks into sequential delegate calls',
    );

    const requests: Array<{
      tasks: ReadonlyArray<{ input: string; instructions?: string }>;
      legacySingle?: boolean;
    }> = [];
    const context = {
      delegate: async (request: {
        tasks: ReadonlyArray<{ input: string; instructions?: string }>;
        legacySingle?: boolean;
      }) => {
        requests.push(request);
        return { results: [] };
      },
      signal: new AbortController().signal,
    } as unknown as OperationContext;

    // 新版调用必须带 title：缺失时明确拒绝，不进入委托链路。
    expect(() =>
      delegate.implementation.invoke({ tasks: [{ task: '缺少标题' }] }, context),
    ).toThrow(OperationRejected);
    expect(requests).toHaveLength(0);

    // 带 title 的新调用正常转发；title 只服务界面展示，不进入子 Agent 输入。
    await delegate.implementation.invoke(
      { tasks: [{ title: '检查配置', task: '检查配置项' }] },
      context,
    );
    expect(requests.at(-1)?.tasks).toEqual([{ input: '检查配置项' }]);

    // 旧日志写的是单任务 { task, instructions? }，恢复时不得因缺少 title 被阻断。
    await delegate.implementation.recover!({ task: '旧任务', instructions: '旧人设' }, context);
    expect(requests.at(-1)).toMatchObject({
      legacySingle: true,
      tasks: [{ input: '旧任务', instructions: '旧人设' }],
    });

    // 旧日志的 tasks 数组同样可能缺少 title。
    await delegate.implementation.recover!(
      { tasks: [{ task: '旧任务 A' }, { task: '旧任务 B' }] },
      context,
    );
    expect(requests.at(-1)?.tasks.map((task) => task.input)).toEqual(['旧任务 A', '旧任务 B']);

    await camp.close();
  });

  it('旧日志的单任务 delegate 输入在重启后仍可恢复，不被新版 tasks Schema 阻断', async () => {
    let childRuns = 0;

    // 父级第一次推理发起委托；重启恢复后父级带着工具结果继续答复。子级只收到旧任务文本。
    const inference: Inference = {
      infer: async (effect) => {
        const userText =
          [...effect.messages].reverse().find((message) => message.role === 'user')?.content ?? '';
        if (userText === '执行旧任务') {
          const toolMessage = effect.messages.find((message) => message.role === 'tool');
          if (toolMessage) return { content: `父级收到：${toolMessage.content}` };
          return {
            content: '',
            stopReason: 'toolUse',
            provider: 'ai',
            model: 'parent-model',
            toolCalls: [
              {
                id: 'old-call',
                name: 'subagent_delegate',
                input: { tasks: [{ title: '旧任务', task: '旧任务文本' }] },
              },
            ],
          };
        }
        childRuns += 1;
        return { content: '旧任务已由子 Agent 完成' };
      },
    };

    const makeCamp = (activeJournal: MemoryAgentJournal) =>
      createCamp({
        providers: [
          provider('journal', {
            agents: offer(JOURNAL, { description: 'Journal' }, activeJournal),
          }),
          provider('ai', { model: offer(INFERENCE, { description: 'Model' }, inference) }),
          createSubagentProvider(),
        ],
      });

    // 1. 先跑一次完整委托，取得真实父 Agent 事件序列作为“历史日志”骨架。
    const journal = new MemoryAgentJournal();
    const camp = await makeCamp(journal);
    const app = createArcher({ camp });
    await app.start();
    const parent = await app.agents.create({
      id: 'legacy-parent',
      instructions: 'Coordinate.',
      inference: { provider: 'ai', model: 'parent-model' },
    });
    const turn = await parent.send('执行旧任务');
    await parent.wait(turn.turnId);
    const rawEvents = await journal.read('legacy-parent');
    await app.stop();
    await camp.close();

    // 2. 截断到委托 Effect 开始处，并把输入改写为旧版单任务结构，模拟字段演进前提交、启动时中断的日志。
    const facts = rawEvents.map((event) => event.fact);
    const createdIndex = facts.findIndex(
      (fact) =>
        fact.scope === 'turn' &&
        fact.event.type === 'effect.created' &&
        fact.event.data.effect.type === 'CALL' &&
        fact.event.data.effect.target.capabilityId === 'delegate',
    );
    expect(createdIndex).toBeGreaterThan(-1);
    const createdFact = facts[createdIndex]!;
    if (
      createdFact.scope !== 'turn' ||
      createdFact.event.type !== 'effect.created' ||
      createdFact.event.data.effect.type !== 'CALL'
    ) {
      throw new Error('测试前置事实不是 CALL 创建事实');
    }
    const effectId = createdFact.event.data.effectId;
    const startedIndex = facts.findIndex(
      (fact, index) =>
        index > createdIndex &&
        fact.scope === 'turn' &&
        fact.event.type === 'effect.started' &&
        fact.event.data.effectId === effectId,
    );
    expect(startedIndex).toBeGreaterThan(-1);

    const legacyFacts: AgentDraft[] = facts.slice(0, startedIndex + 1).map((fact, index) => {
      if (index !== createdIndex) return fact;
      if (
        fact.scope !== 'turn' ||
        fact.event.type !== 'effect.created' ||
        fact.event.data.effect.type !== 'CALL'
      ) {
        throw new Error('测试前置事实不是 CALL 创建事实');
      }
      return {
        ...fact,
        event: {
          ...fact.event,
          data: {
            ...fact.event.data,
            effect: { ...fact.event.data.effect, input: { task: '旧任务文本' } },
          },
        },
      };
    });

    const legacyJournal = new MemoryAgentJournal();
    await legacyJournal.append({
      agentId: 'legacy-parent',
      expectedSeq: 0,
      drafts: legacyFacts,
    });

    // 3. 重启：恢复路径必须接受旧输入，并以原 effectId 作为 requestId 完成委托与收尾。
    const legacyCamp = await makeCamp(legacyJournal);
    const restoredApp = createArcher({ camp: legacyCamp });
    running.push(restoredApp);
    await restoredApp.start();
    const restored = (await restoredApp.agents.get('legacy-parent'))!;
    await vi.waitFor(
      async () => {
        const state = await restored.getState();
        expect(state.messages.at(-1)?.content).toContain('父级收到：');
        expect(state.activeTurn).toBeNull();
      },
      { timeout: 5000 },
    );

    const completed = (await restored.events()).find(
      (event) =>
        event.fact.scope === 'turn' &&
        event.fact.event.type === 'effect.completed' &&
        event.fact.event.data.effectType === 'CALL' &&
        event.fact.event.data.effectId === effectId,
    );
    expect(completed).toBeDefined();
    if (
      completed?.fact.scope !== 'turn' ||
      completed.fact.event.type !== 'effect.completed' ||
      completed.fact.event.data.effectType !== 'CALL'
    ) {
      throw new Error('委托 Effect 未完成');
    }
    const value = completed.fact.event.data.result.value as {
      agentId: string;
      output?: string;
      results?: unknown;
    };
    // 旧日志恢复保持单任务返回契约，不强行改写成新版 results 数组。
    expect(value.results).toBeUndefined();
    expect(value.agentId).toMatch(/^sub-/);
    expect(value.output).toContain('旧任务已由子 Agent 完成');

    const children = await restoredApp.agents.list({
      parent: { agentId: 'legacy-parent', turnId: turn.turnId },
    });
    expect(children).toHaveLength(1);
    expect(children[0]!.owner?.requestId).toBe(effectId);
    expect(children[0]!.owner?.input).toBe('旧任务文本');
    expect(childRuns).toBe(2);

    await restoredApp.stop();
    await legacyCamp.close();
  });
});
