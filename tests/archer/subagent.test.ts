/** Phase 3 统一 Subagent 执行路径集成测试。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Archer, type Inference } from '@archer/contracts';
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
              { id: 'del-1', name: 'subagent_delegate', input: { task: 'Inspect config' } },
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
        ? [fact.data.result.value as { agentId: string; turnId: string; stats: unknown }]
        : [];
    });
    expect(completed).toHaveLength(1);
    const childId = completed[0]!.agentId;
    expect(childId).toMatch(/^sub-/);
    expect(completed[0]!.stats).toEqual({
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
                            arguments: JSON.stringify({ task: 'Check status' }),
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

    // 验证同委托身份重入幂等：用相同的 context.call 再次调用 delegate.invoke 不会重复推理
    const delegateRef = camp.list(TOOL).find((t) => t.ref.capabilityId === 'delegate')!.ref;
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
      requestId: effectId,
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
                    toolCalls: [{ id: 'd-1', name: 'subagent_delegate', input: { task: 'Loop' } }],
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

    const failedEvent = (await parent.events()).find(
      (e) => e.fact.scope === 'turn' && e.fact.event.type === 'effect.failed',
    );
    expect(
      failedEvent?.fact.scope === 'turn' && failedEvent.fact.event.type === 'effect.failed',
    ).toBe(true);
    if (failedEvent?.fact.scope === 'turn' && failedEvent.fact.event.type === 'effect.failed') {
      expect(failedEvent.fact.event.data.error.details).toMatchObject({
        stats: {
          status: 'failed',
          inferenceSteps: 1,
          inferenceRequests: 1,
          usage: { reportedRequests: 0, unknownRequests: 1 },
        },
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
                      { id: 'delegate', name: 'subagent_delegate', input: { task: 'Inspect' } },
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
                    toolCalls: [{ id: 'd-h', name: 'subagent_delegate', input: { task: 'Ask' } }],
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
        calls: [{ target: delegateEntry.ref, input: { task: 'Batch' } }],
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
    const failure = (await parent.events()).find(
      (event) => event.fact.event.type === 'effect.failed',
    );
    expect(
      failure?.fact.event.type === 'effect.failed' && failure.fact.event.data.error.details,
    ).toMatchObject({ stats: { status: 'cancelled' } });

    await app.stop();
    await camp.close();
  });
});
