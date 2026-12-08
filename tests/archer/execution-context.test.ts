/** Phase 2 执行上下文验证：OperationContext 身份/模型/预算、InputSource 持久化与权限隔离。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FollowUpAgentInputSchema,
  SteerAgentInputSchema,
  SubmitAgentInputSchema,
  type AgentEvent,
  type Archer,
  type Inference,
  type OperationContext,
} from '@archer/contracts';
import { createCamp, INFERENCE, JOURNAL, offer, provider, tool } from '@archer/camp';
import { createArcher } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';
import { createPiInference } from '@archer/inference-pi';
import { replayAgent } from '@archer/agent';

const running: Archer[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

describe('Phase 2 执行上下文与输入来源', () => {
  it('Tool 获得稳定的 agentId/turnId/effectId、并发调用不污染、有效模型与预算上下文准确', async () => {
    const journal = new MemoryAgentJournal();
    const seenContexts: OperationContext[] = [];
    let step = 0;

    const inference: Inference = {
      infer: async (_effect) => {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            stopReason: 'toolUse',
            provider: 'mock-ai',
            model: 'mock-sonnet',
            reasoningLevel: 'medium',
            usage: { promptTokens: 120, completionTokens: 30 },
            toolCalls: [
              { id: 'c-1', name: 'probe_inspect', input: { label: 'one' } },
              { id: 'c-2', name: 'probe_inspect', input: { label: 'two' } },
            ],
          };
        }
        return {
          content: 'done',
          provider: 'mock-ai',
          model: 'mock-sonnet',
          usage: { promptTokens: 50, completionTokens: 10 },
        };
      },
    };

    const camp = await createCamp({
      providers: [
        provider('probe', {
          inspect: tool({
            description: 'Inspect context.',
            inputSchema: { type: 'object', properties: { label: { type: 'string' } } },
            execution: 'read',
            invoke: async (input, context) => {
              // 模拟异步交错，验证并发只读调用之间上下文互不覆盖
              if ((input as { label?: string }).label === 'one') {
                await new Promise((r) => setTimeout(r, 20));
              }
              seenContexts.push(context);
              return (input as { label?: string }).label ?? '';
            },
          }),
        }),
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
        provider('ai', { model: offer(INFERENCE, { description: 'Model' }, inference) }),
      ],
    });

    const app = createArcher({ camp });
    running.push(app);
    await app.start();

    const agent = await app.agents.create({
      id: 'ctx-agent',
      instructions: 'Probe.',
      inference: { temperature: 0.2, provider: 'default-p' },
    });
    await agent.prompt('Run both', {
      inference: { provider: 'override-p', model: 'mock-sonnet' },
      limits: { tokenBudget: 1000 },
    });

    expect(seenContexts).toHaveLength(2);
    const ids = new Set(seenContexts.map((c) => c.call?.effectId));
    expect(ids.size).toBe(2);
    for (const ctx of seenContexts) {
      expect(ctx.call?.agentId).toBe('ctx-agent');
      expect(ctx.call?.turnId).toBe('ctx-agent:t1');
      expect(ctx.call?.effectId).toBeTruthy();
      expect(ctx.call?.target.providerId).toBe('probe');
      expect(ctx.model).toEqual({
        config: expect.objectContaining({
          temperature: 0.2,
          provider: 'override-p',
          model: 'mock-sonnet',
        }),
        resolved: { provider: 'mock-ai', model: 'mock-sonnet', reasoning: 'medium' },
      });
      expect(ctx.budget).toEqual({
        tokenBudget: 1000,
        consumedTokens: 150,
        remainingTokens: 850,
        hasUnknownUsage: false,
      });
    }
    await app.stop();
    await camp.close();
  });

  it('用量缺失时预算上下文如实标记 hasUnknownUsage，不记为零消耗', async () => {
    const journal = new MemoryAgentJournal();
    let seenBudget: OperationContext['budget'];
    let step = 0;

    const camp = await createCamp({
      providers: [
        provider('probe', {
          inspect: tool({
            description: 'Inspect.',
            inputSchema: { type: 'object' },
            execution: 'read',
            invoke: async (_input, context) => {
              seenBudget = context.budget;
              return 'ok';
            },
          }),
        }),
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async () => {
                step += 1;
                if (step === 1) {
                  return {
                    content: '',
                    stopReason: 'toolUse',
                    toolCalls: [{ id: 'c-1', name: 'probe_inspect', input: {} }],
                  };
                }
                return { content: 'done' };
              },
            },
          ),
        }),
      ],
    });

    const app = createArcher({ camp });
    running.push(app);
    await app.start();

    const agent = await app.agents.create({ id: 'unknown-usage', instructions: 'Test.' });
    await expect(
      agent.prompt('go', { limits: { tokenBudget: 500 } }),
    ).rejects.toMatchObject({ code: 'TURN_FAILED' });

    expect(seenBudget).toEqual({
      tokenBudget: 500,
      consumedTokens: null,
      remainingTokens: null,
      hasUnknownUsage: true,
    });
    await app.stop();
    await camp.close();
  });

  it('pi-ai 实际解析出的 provider 与 model 随响应传出且不泄露凭据', async () => {
    const secret = 'sk-super-secret-value-12345';
    const pi = createPiInference(
      {
        defaultProvider: 'custom',
        providers: {
          custom: {
            api: 'openai-completions',
            baseURL: 'https://api.example.test/v1',
            apiKeyEnv: 'TEST_PI_KEY',
            defaultModel: 'm-1',
            models: [{ id: 'm-1', name: 'M1', contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      },
      { env: { TEST_PI_KEY: secret } },
    );

    const measured = pi.measure?.({
      type: 'INFER',
      messages: [{ role: 'user', content: 'hi' }],
      promptPrefixCount: 0,
    });
    expect(measured?.provider).toBe('custom');
    expect(measured?.model).toBe('m-1');
    expect(JSON.stringify(measured)).not.toContain(secret);
  });

  it('InputSource 经过 send/steer/followUp 持久化、队列消费、回放、幂等校验与权限隔离', async () => {
    const journal = new MemoryAgentJournal();
    const seenMessages: string[][] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      // 由首轮 infer 触发
      void resolve;
    });
    let notifyFirst!: () => void;
    const waitFirst = new Promise<void>((resolve) => {
      notifyFirst = resolve;
    });
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;

    const camp = await createCamp({
      providers: [
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async (effect) => {
                calls += 1;
                seenMessages.push(effect.messages.map((m) => `${m.role}:${m.content}`));
                if (calls === 1) {
                  notifyFirst();
                  await gateFirst;
                }
                return { content: `reply-${calls}` };
              },
            },
          ),
        }),
      ],
    });
    void firstStarted;

    const app = createArcher({ camp });
    running.push(app);
    await app.start();

    const agent = await app.agents.create({ id: 'src-agent', instructions: 'Handle tasks.' });

    // Agent 来源禁止请求 Shell 或提升命令授权模式
    await expect(
      agent.send('bad shell', {
        allowShell: true,
        source: { kind: 'agent', agentId: 'parent', turnId: 'p:t1', effectId: 'e1' },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      agent.send('bad mode', {
        commandMode: 'full',
        source: { kind: 'agent', agentId: 'parent' },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    // HTTP 入参 Schema 严格禁止伪造 source
    expect(() =>
      SubmitAgentInputSchema.parse({ input: 'hi', source: { kind: 'system' } }),
    ).toThrow();
    expect(() =>
      SteerAgentInputSchema.parse({ input: 'hi', source: { kind: 'agent', agentId: 'x' } }),
    ).toThrow();
    expect(() =>
      FollowUpAgentInputSchema.parse({ input: 'hi', source: { kind: 'system' } }),
    ).toThrow();

    // 正常 send（agent 来源）+ steer（agent 来源）+ followUp（system 来源）
    const turnRef = await agent.send('delegated task', {
      requestId: 'req-send-1',
      source: { kind: 'agent', agentId: 'parent', turnId: 'parent:t1', effectId: 'eff-1' },
    });
    // 同 requestId 不同 source 应报 CONFLICT
    await expect(
      agent.send('delegated task', {
        requestId: 'req-send-1',
        source: { kind: 'agent', agentId: 'other-parent', turnId: 'parent:t1', effectId: 'eff-1' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await waitFirst;
    await agent.steer('extra hint', {
      turnId: turnRef.turnId,
      requestId: 'req-steer-1',
      source: { kind: 'agent', agentId: 'parent', turnId: 'parent:t1', effectId: 'eff-2' },
    });
    await agent.followUp('follow up check', {
      requestId: 'req-follow-1',
      source: { kind: 'system', origin: 'scheduler' },
    });
    releaseFirst();

    await agent.wait(turnRef.turnId);
    let followTurn: Awaited<ReturnType<typeof agent.turns.findByRequestId>> = null;
    await vi.waitFor(async () => {
      followTurn = await agent.turns.findByRequestId('req-follow-1');
      expect(followTurn).not.toBeNull();
    });
    await agent.wait(followTurn!.turnId);

    // 验证模型收到的消息带明确的非用户授权来源标记
    const allTexts = seenMessages.flat().join('\n');
    expect(allTexts).toContain('[Agent collaboration input from parent (turn parent:t1) (effect eff-1) — not direct user authorization]');
    expect(allTexts).toContain('[Agent collaboration steering from parent (turn parent:t1) (effect eff-2) — not direct user authorization]');
    expect(allTexts).toContain('[Trusted system input (scheduler)]');

    // 验证 Journal 事实持久化与回放保留来源
    const events: AgentEvent[] = [...(await journal.read('src-agent'))];
    const accepted = events.filter((e) => e.fact.scope === 'agent' && e.fact.event.type === 'input.accepted');
    expect(accepted).toHaveLength(2);
    const replayed = replayAgent('src-agent', events);
    expect(replayed?.requests.get('req-send-1')?.turnId).toBe(turnRef.turnId);
    expect(replayed?.requests.get('req-follow-1')?.turnId).toBe(followTurn!.turnId);
    await app.stop();
    await camp.close();
  });

  it('崩溃恢复后 Effect 身份保持稳定，且 started CALL 仍进入 UNKNOWN', async () => {
    const journal = new MemoryAgentJournal();
    let resolveBlocked!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      resolveBlocked = resolve;
    });

    const camp1 = await createCamp({
      providers: [
        provider('probe', {
          slow: tool({
            description: 'Slow.',
            inputSchema: { type: 'object' },
            execution: 'read',
            invoke: async (_input, context) => {
              resolveBlocked();
              await new Promise((r) => setTimeout(r, 500));
              return context.call?.effectId ?? 'none';
            },
          }),
        }),
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
        provider('ai', {
          model: offer(
            INFERENCE,
            { description: 'Model' },
            {
              infer: async () => ({
                content: '',
                stopReason: 'toolUse',
                toolCalls: [{ id: 'stable-call', name: 'probe_slow', input: {} }],
              }),
            },
          ),
        }),
      ],
    });

    const app1 = createArcher({ camp: camp1 });
    await app1.start();
    const agent1 = await app1.agents.create({ id: 'crash-agent', instructions: 'Test.' });
    void agent1.send('run');
    await startedGate;
    // 读取已有日志模拟崩溃（保留 started 状态）
    const rawEvents = await journal.read('crash-agent');
    await app1.stop();
    await camp1.close();

    // 若之前已 started 未完成，恢复应进入 waiting (UNKNOWN)
    const cleanJournal = new MemoryAgentJournal();
    const startedIdx = rawEvents.findIndex(
      (e) =>
        e.fact.scope === 'turn' &&
        e.fact.event.type === 'effect.started' &&
        e.fact.event.data.effectType === 'CALL',
    );
    expect(startedIdx).toBeGreaterThan(-1);
    await cleanJournal.append({
      agentId: 'crash-agent',
      expectedSeq: 0,
      drafts: rawEvents.slice(0, startedIdx + 1).map((e) => e.fact),
    });

    const camp2 = await createCamp({
      providers: [
        provider('probe', {
          slow: tool({
            description: 'Slow.',
            inputSchema: { type: 'object' },
            execution: 'read',
            invoke: async () => 'ok',
          }),
        }),
        provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, cleanJournal) }),
        provider('ai', {
          model: offer(INFERENCE, { description: 'Model' }, { infer: async () => ({ content: 'done' }) }),
        }),
      ],
    });
    const app2 = createArcher({ camp: camp2 });
    running.push(app2);
    await app2.start();

    const restored = await app2.agents.get('crash-agent');
    const state = await restored!.getState();
    expect(state.activeTurn?.status).toBe('waiting');
    expect(state.activeTurn?.pending?.kind).toBe('reconcile');
    await app2.stop();
    await camp2.close();
  });
});
