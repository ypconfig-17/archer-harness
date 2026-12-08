/** 统一程序委托与 Tool 适配：真实 Journal 故障、资源分配、观察恢复和生命周期。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArcherError,
  type AgentJournal,
  type Archer,
  type CreateAgentOptions,
  type DelegateInput,
  type ExecutionPolicy,
  type InferEffect,
  type InferResult,
  type Provider,
  type ProviderDefinition,
  type InferConfig,
  type SendOptions,
} from '@archer/contracts';
import {
  createCamp,
  INFERENCE,
  JOURNAL,
  TOOL,
  offer,
  provider,
  tool,
  scopeCamp,
} from '@archer/camp';
import { createArcher, createSubagentProvider } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  options: {
    journal?: AgentJournal;
    execution?: Partial<ExecutionPolicy>;
    toolDelegates?: boolean;
    child?: (effect: InferEffect) => Promise<InferResult>;
    parent?: (effect: InferEffect) => Promise<InferResult>;
    model?: InferConfig;
    scope?: DelegateInput['scope'];
    workspace?: CreateAgentOptions['workspace'];
    sendOptions?: SendOptions;
    providers?: Array<Provider | ProviderDefinition>;
  } = {},
) {
  const journal = options.journal ?? new MemoryAgentJournal();
  let childRequests = 0;
  const camp = await createCamp({
    providers: [
      provider('journal', { agents: offer(JOURNAL, { description: 'Journal' }, journal) }),
      provider('human', {
        ask: tool({
          description: 'Ask human',
          execution: 'read',
          interaction: 'human',
          inputSchema: { type: 'object' },
          invoke: async () => 'answer',
        }),
      }),
      provider('ai', {
        model: offer(
          INFERENCE,
          { description: 'Model' },
          {
            infer: async (effect) => {
              if (effect.messages[0]?.content.includes('PARENT')) {
                if (options.parent) return options.parent(effect);
                if (effect.messages.some((message) => message.role === 'tool'))
                  return {
                    content: 'parent done',
                    usage: { promptTokens: 3, completionTokens: 2 },
                  };
                return {
                  content: '',
                  stopReason: 'toolUse' as const,
                  usage: { promptTokens: 3, completionTokens: 2 },
                  toolCalls: [
                    {
                      id: 'request',
                      name: options.toolDelegates ? 'subagent_delegate' : 'human_ask',
                      input: options.toolDelegates
                        ? { tasks: [{ title: '任务', task: 'work' }] }
                        : {},
                    },
                  ],
                };
              }
              childRequests += 1;
              return options.child
                ? options.child(effect)
                : { content: 'child done', usage: { promptTokens: 3, completionTokens: 2 } };
            },
          },
        ),
      }),
      ...(options.providers ?? []),
      createSubagentProvider(),
      createSubagentProvider({ id: 'other' }),
    ],
  });
  let app: Archer = createArcher({ camp, execution: options.execution });
  await app.start();
  cleanups.push(async () => {
    await app.stop();
    await camp.close();
  });
  const parent = await app.agents.create({
    id: 'parent',
    instructions: 'PARENT',
    inference: options.model ?? { provider: 'service', model: 'parent-model' },
    scope: options.scope,
    workspace: options.workspace,
  });
  const parentTurn = await parent.send('start', options.sendOptions);
  if (!options.toolDelegates)
    await vi.waitFor(async () =>
      expect((await parent.turns.get(parentTurn.turnId))?.status).toBe('waiting'),
    );
  const request = (id = 'program'): DelegateInput => ({
    parent: parentTurn,
    requestId: id,
    input: 'work',
  });
  return {
    get app() {
      return app;
    },
    camp,
    parent,
    parentTurn,
    journal,
    request,
    childRequests: () => childRequests,
    restart: async () => {
      await app.stop();
      app = createArcher({ camp, execution: options.execution });
      await app.start();
    },
  };
}

async function expectUnknown(h: Awaited<ReturnType<typeof setup>>) {
  await vi.waitFor(async () =>
    expect((await h.parent.turns.get(h.parentTurn.turnId))?.pending?.kind).toBe('reconcile'),
  );
  expect(
    (await h.parent.turns.events(h.parentTurn.turnId)).some(
      (event) => event.type === 'effect.failed',
    ),
  ).toBe(false);
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('统一本地委托边界', () => {
  it.each(['create', 'submit'] as const)(
    '%s 已持久化但确认与权威读取均不可得时保持 UNKNOWN，重启读取原任务',
    async (stage) => {
      const base = new MemoryAgentJournal();
      let unavailable = false;
      let injected = false;
      const journal: AgentJournal = {
        ids: () => base.ids(),
        read: async (id, after) => {
          if (unavailable && id.startsWith('sub-')) throw new Error('read disconnected');
          return base.read(id, after);
        },
        append: async (input) => {
          const result = await base.append(input);
          if (
            !injected &&
            input.agentId.startsWith('sub-') &&
            input.drafts.some(
              (draft) =>
                draft.event.type === (stage === 'create' ? 'agent.created' : 'input.accepted'),
            )
          ) {
            injected = true;
            unavailable = true;
            throw new ArcherError('COMMIT_UNKNOWN', 'append confirmation lost');
          }
          return result;
        },
      };
      const h = await setup({ journal, toolDelegates: true });
      await expectUnknown(h);
      const childId = (await base.ids()).find((id) => id.startsWith('sub-'))!;
      expect(childId).toBeTruthy();
      unavailable = false;
      await h.restart();
      const parent = (await h.app.agents.get('parent'))!;
      await vi.waitFor(async () =>
        expect((await parent.turns.get(h.parentTurn.turnId))?.status).toBe('completed'),
      );
      expect((await base.ids()).filter((id) => id.startsWith('sub-'))).toEqual([childId]);
      expect(h.childRequests()).toBe(1);
      const children = await h.app.agents.list({ parent: h.parentTurn });
      expect(children).toHaveLength(1);
      expect(children[0]!.owner?.source).toMatchObject({
        kind: 'agent',
        ...h.parentTurn,
        effectId: expect.any(String),
      });
    },
  );

  it('已确认没有提交的创建失败释放准入，不泄漏名额', async () => {
    const base = new MemoryAgentJournal();
    let reject = true;
    const journal: AgentJournal = {
      ids: () => base.ids(),
      read: (...args) => base.read(...args),
      append: async (input) => {
        if (reject && input.agentId.startsWith('sub-')) throw new Error('before append');
        return base.append(input);
      },
    };
    const h = await setup({ journal, execution: { maxDelegatedTurns: 1 } });
    await expect(h.app.agents.delegate(h.request())).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
    expect(await base.ids()).toEqual(['parent']);
    reject = false;
    const ref = await h.app.agents.delegate(h.request('next'));
    expect((await (await h.app.agents.get(ref.agentId))!.observe(ref.turnId)).output).toBe(
      'child done',
    );
  });

  it.each(['create', 'submit'] as const)(
    '%s 超时不释放未完成提交；迟到确认按父取消事实收束',
    async (stage) => {
      const base = new MemoryAgentJournal();
      const gate = deferred();
      let entered = false;
      const journal: AgentJournal = {
        ids: () => base.ids(),
        read: (...args) => base.read(...args),
        append: async (input) => {
          if (
            !entered &&
            input.agentId.startsWith('sub-') &&
            input.drafts.some(
              (draft) =>
                draft.event.type === (stage === 'create' ? 'agent.created' : 'input.accepted'),
            )
          ) {
            entered = true;
            await gate.promise;
          }
          return base.append(input);
        },
      };
      const h = await setup({
        journal,
        execution: { maxDelegatedTurns: 1, observationTimeoutMs: 30 },
      });
      try {
        await expect(h.app.agents.delegate(h.request())).rejects.toMatchObject({ code: 'ABORTED' });
        expect(entered).toBe(true);
        await h.parent.abort();
        gate.release();
        await vi.waitFor(async () =>
          expect(await h.app.agents.list({ parent: h.parentTurn })).toHaveLength(1),
        );
        const child = (await h.app.agents.list({ parent: h.parentTurn }))[0]!;
        await vi.waitFor(async () =>
          expect((await (await h.app.agents.get(child.id))!.getState()).activeTurnId).toBeNull(),
        );
        expect(h.childRequests()).toBe(0);
      } finally {
        gate.release();
      }
    },
  );

  it('目标已完成而观察临时失败后，结果仍可确定查询，不重算任务', async () => {
    const h = await setup();
    const ref = await h.app.agents.delegate(h.request());
    const child = (await h.app.agents.get(ref.agentId))!;
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      child.turns.result(ref.turnId, { signal: cancelled.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    const outcome = await child.observe(ref.turnId);
    expect(outcome).toMatchObject({ output: 'child done', stats: { status: 'completed' } });
    await expect(h.app.agents.delegate(h.request())).resolves.toEqual(ref);
    expect(h.childRequests()).toBe(1);
    expect((await child.turns.get(ref.turnId))?.source).toEqual({ kind: 'agent', ...h.parentTurn });
  });

  it('忽略取消的计算不释放引擎名额，迟到终态释放；观察期限不无限延长', async () => {
    const gate = deferred();
    const h = await setup({
      execution: { maxDelegatedTurns: 1 },
      child: async () => {
        await gate.promise;
        return { content: 'late' };
      },
    });
    try {
      const ref = await h.app.agents.delegate(h.request());
      const child = (await h.app.agents.get(ref.agentId))!;
      await expect(
        child.observe(ref.turnId, {
          timeoutMs: 20,
          cancellationTimeoutMs: 20,
          cancelOnAbort: true,
        }),
      ).rejects.toMatchObject({ code: 'OBSERVATION_INTERRUPTED' });
      expect((await child.turns.get(ref.turnId))?.status).toBe('cancelling');
      await expect(h.app.agents.delegate(h.request('next'))).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      gate.release();
      const result = await child.observe(ref.turnId);
      expect(result.stats.status).toBe('cancelled');
      const next = await h.app.agents.delegate(h.request('next'));
      expect(next.agentId).not.toBe(ref.agentId);
    } finally {
      gate.release();
    }
  });

  it('父级取消自动传播到所属 Turn，保留未收束子计算事实', async () => {
    const gate = deferred();
    const h = await setup({
      child: async () => {
        await gate.promise;
        return { content: 'late' };
      },
    });
    try {
      const ref = await h.app.agents.delegate(h.request());
      const child = (await h.app.agents.get(ref.agentId))!;
      await vi.waitFor(() => expect(h.childRequests()).toBe(1));
      await h.parent.abort();
      await vi.waitFor(async () =>
        expect((await child.turns.get(ref.turnId))?.status).toBe('cancelling'),
      );
      gate.release();
      expect((await child.observe(ref.turnId)).stats.status).toBe('cancelled');
    } finally {
      gate.release();
    }
  });

  it('子工具 UNKNOWN 与 abort 失败都不伪造取消，也不释放额度', async () => {
    const h = await setup({
      execution: { maxDelegatedTurns: 1 },
      providers: [
        provider('business', {
          write: tool({
            description: 'Write',
            inputSchema: { type: 'object' },
            execution: 'write',
            invoke: async () => {
              throw new Error('unknown write');
            },
          }),
        }),
      ],
      child: async () => ({
        content: '',
        stopReason: 'toolUse',
        toolCalls: [{ id: 'w', name: 'business_write', input: {} }],
      }),
    });
    const ref = await h.app.agents.delegate({ ...h.request(), scope: { readOnlyTools: false } });
    const child = (await h.app.agents.get(ref.agentId))!;
    await expect(
      child.observe(ref.turnId, {
        stopOnWaiting: true,
        cancelOnAbort: true,
        cancellationTimeoutMs: 20,
      }),
    ).rejects.toMatchObject({ code: 'OBSERVATION_INTERRUPTED' });
    expect((await child.turns.get(ref.turnId))?.pending?.kind).toBe('reconcile');
    await expect(h.app.agents.delegate(h.request('next'))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(h.childRequests()).toBe(1);
  });

  it.each(['reject', 'hang'] as const)(
    '取消提交 %s 时观察仍有限，任务未终止不能释放资源',
    async (mode) => {
      const base = new MemoryAgentJournal();
      const computation = deferred();
      const cancellation = deferred();
      const journal: AgentJournal = {
        ids: () => base.ids(),
        read: (...args) => base.read(...args),
        append: async (input) => {
          if (
            input.agentId.startsWith('sub-') &&
            input.drafts.some(
              (draft) =>
                draft.event.type === 'command.accepted' && draft.event.data.command === 'abort',
            )
          ) {
            if (mode === 'reject') throw new Error('abort before append');
            await cancellation.promise;
          }
          return base.append(input);
        },
      };
      const h = await setup({
        journal,
        execution: { maxDelegatedTurns: 1 },
        child: async () => {
          await computation.promise;
          return { content: 'late' };
        },
      });
      try {
        const ref = await h.app.agents.delegate(h.request());
        const child = (await h.app.agents.get(ref.agentId))!;
        const started = Date.now();
        await expect(
          child.observe(ref.turnId, {
            timeoutMs: 20,
            cancellationTimeoutMs: 20,
            cancelOnAbort: true,
          }),
        ).rejects.toMatchObject({ code: 'OBSERVATION_INTERRUPTED' });
        expect(Date.now() - started).toBeLessThan(1000);
        expect((await child.turns.get(ref.turnId))?.status).toBe('running');
        await expect(h.app.agents.delegate(h.request('next'))).rejects.toMatchObject({
          code: 'CONFLICT',
        });
        cancellation.release();
        computation.release();
        const known = await child.observe(ref.turnId);
        expect(['completed', 'cancelled']).toContain(known.stats.status);
      } finally {
        cancellation.release();
        computation.release();
      }
    },
  );

  it('并行子任务原子预留父 Token 预算，拒绝重复领取，结束后只退还已确认未用额度', async () => {
    const gate = deferred();
    const h = await setup({
      execution: {
        defaultLimits: { maxInferenceSteps: 128, tokenBudget: 100 },
        maxDelegatedTurns: 4,
      },
      child: async () => {
        await gate.promise;
        return { content: 'charged', usage: { promptTokens: 10, completionTokens: 10 } };
      },
    });
    try {
      const results = await Promise.allSettled(
        [1, 2].map((index) =>
          h.app.agents.delegate({ ...h.request(`budget-${index}`), limits: { tokenBudget: 60 } }),
        ),
      );
      const admitted = results.filter((result) => result.status === 'fulfilled');
      expect(admitted).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      const children = await h.app.agents.list({ parent: h.parentTurn });
      expect(children).toHaveLength(1);
      expect(children[0]!.owner?.limits.tokenBudget).toBe(60);
      gate.release();
      const ref = admitted[0]!.status === 'fulfilled' ? admitted[0]!.value : undefined;
      await (await h.app.agents.get(ref!.agentId))!.observe(ref!.turnId);
      // 父已用 5，首个子任务实际用 20，原预留 60 的未用部分可重新分配。
      const next = await h.app.agents.delegate({
        ...h.request('reclaimed'),
        limits: { tokenBudget: 70 },
      });
      expect(
        (await (await h.app.agents.get(next.agentId))!.observe(next.turnId)).stats.status,
      ).toBe('completed');
      await expect(
        h.app.agents.delegate({ ...h.request('overdraft'), limits: { tokenBudget: 60 } }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    } finally {
      gate.release();
    }
  });

  it('终态用量未知不当成零，重启后仍占用父预算', async () => {
    const h = await setup({
      execution: { defaultLimits: { maxInferenceSteps: 64, tokenBudget: 100 } },
      child: async () => ({ content: 'unknown usage' }),
    });
    const ref = await h.app.agents.delegate({ ...h.request(), limits: { tokenBudget: 50 } });
    expect(
      (await (await h.app.agents.get(ref.agentId))!.observe(ref.turnId)).stats.usage
        .unknownRequests,
    ).toBe(1);
    await expect(h.app.agents.delegate(h.request('next'))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await h.restart();
    await expect(h.app.agents.delegate(h.request('next'))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it.each([{}, { provider: 'service' }])(
    '缺失或不完整父路由明确拒绝，不采用全局默认模型',
    async (model) => {
      const h = await setup({ model });
      await expect(h.app.agents.delegate(h.request())).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      expect(await h.journal.ids()).toEqual(['parent']);
    },
  );

  it('身份、scope 与 workspace 不可越权；委托后直接 Agent API 不能绕过固定提交', async () => {
    const h = await setup({ scope: { denyCapabilities: ['business:write'] } });
    await expect(
      h.app.agents.delegate({ ...h.request(), parent: { agentId: 'missing', turnId: 'missing' } }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const ref = await h.app.agents.delegate({
      ...h.request(),
      scope: { denyCapabilities: ['other:delegate'], readOnlyTools: true },
    });
    const child = (await h.app.agents.get(ref.agentId))!;
    expect((await child.getState()).scope?.denyCapabilities).toEqual(
      expect.arrayContaining(['business:write', 'other:delegate']),
    );
    await expect(child.send('elevate', { allowShell: true })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(child.steer('new user authorization')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(
      h.app.agents.configureExecution(ref.agentId, {
        expectedRevision: 0,
        workspaceAccess: 'edit',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('重复身份原子幂等，请求或来源不匹配明确拒绝', async () => {
    const h = await setup();
    const refs = await Promise.all(
      Array.from({ length: 4 }, () => h.app.agents.delegate(h.request())),
    );
    expect(new Set(refs.map((ref) => ref.turnId)).size).toBe(1);
    await expect(h.app.agents.delegate({ ...h.request(), input: 'changed' })).rejects.toMatchObject(
      { code: 'CONFLICT' },
    );
    const child = (await h.app.agents.get(refs[0]!.agentId))!;
    await child.observe(refs[0]!.turnId);
    await expect(
      child.send('work', { requestId: 'program', source: { kind: 'system' } }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.childRequests()).toBe(1);
  });

  it('程序与不同 Provider 委托共享准入，受委托主体不能递归', async () => {
    const gate = deferred();
    const h = await setup({
      execution: { maxDelegatedTurns: 1 },
      child: async () => {
        await gate.promise;
        return { content: 'done' };
      },
    });
    try {
      const ref = await h.app.agents.delegate(h.request());
      await expect(
        h.app.agents.delegate({ parent: ref, requestId: 'recurse', input: 'work' }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      const direct = h.camp
        .list(TOOL)
        .filter((entry) => ['other', 'subagent'].includes(entry.ref.providerId));
      expect(direct).toHaveLength(2);
      for (const entry of direct) expect(entry.metadata.execution).toBe('write');
      await expect(h.app.agents.delegate(h.request('another'))).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    } finally {
      gate.release();
    }
  });

  it.each(['allowProviders', 'allowCapabilities'] as const)(
    '%s 空交集禁止全部，不能从全局 Camp 重取模型',
    async (field) => {
      const h = await setup({
        scope:
          field === 'allowProviders'
            ? { allowProviders: ['ai', 'human', 'subagent'] }
            : { allowCapabilities: ['ai:model', 'human:ask', 'subagent:delegate'] },
      });
      const pending = h.app.agents.delegate({
        ...h.request(),
        scope:
          field === 'allowProviders'
            ? { allowProviders: ['business'] }
            : { allowCapabilities: ['business:read'] },
      });
      // 缺少推理能力时提交可返回，运行保持明确 blocked；不能扩大权限以完成任务。
      const ref = await pending;
      const child = (await h.app.agents.get(ref.agentId))!;
      const state = await child.getState();
      expect(state.scope?.[field]).toEqual([]);
      const scoped = scopeCamp(h.camp, state.scope!);
      expect(scoped.providers()).toEqual([]);
      expect(() => scoped.resolve(h.camp.list(INFERENCE)[0]!.ref, INFERENCE)).toThrow();
      expect(h.childRequests()).toBe(0);
    },
  );

  it('超过 200 条事件只投影指定任务，重启与 Provider 刷新不扩大权限，实例可卸载', async () => {
    let step = 0;
    let version = 1;
    const h = await setup({
      execution: { defaultLimits: { maxInferenceSteps: 128 } },
      providers: [
        {
          id: 'fs',
          create: () =>
            provider(
              'fs',
              {
                read: tool({
                  description: `read ${version}`,
                  execution: version === 1 ? 'read' : 'write',
                  inputSchema: { type: 'object' },
                  invoke: async () => 'ok',
                }),
              },
              { identity: { version } },
            ),
        },
      ],
      child: async () => {
        step += 1;
        const usage = step === 1 ? {} : { usage: { promptTokens: 3, completionTokens: 2 } };
        return step >= 12
          ? { content: 'FINAL CHILD ANSWER', ...usage }
          : {
              content: '',
              stopReason: 'toolUse',
              ...usage,
              toolCalls: Array.from({ length: 10 }, (_, index) => ({
                id: `r${step}-${index}`,
                name: 'fs_read',
                input: {},
              })),
            };
      },
    });
    const ref = await h.app.agents.delegate({
      ...h.request(),
      scope: { readOnlyTools: true },
    });
    const child = (await h.app.agents.get(ref.agentId))!;
    expect(await child.observe(ref.turnId)).toMatchObject({
      output: 'FINAL CHILD ANSWER',
      stats: {
        status: 'completed',
        inferenceSteps: 12,
        inferenceRequests: 12,
        toolCalls: 110,
        usage: { reportedRequests: 11, unknownRequests: 1, promptTokens: 33, completionTokens: 22 },
      },
    });
    expect(await child.turns.events(ref.turnId)).toHaveLength(200);
    await vi.waitFor(() =>
      expect(
        (h.app.agents as import('@archer/runtime').AgentRegistry)
          .runtimes()
          .some((runtime) => runtime.id === ref.agentId),
      ).toBe(false),
    );
    version = 2;
    await h.camp.refreshProvider('fs');
    await h.restart();
    const restored = (await h.app.agents.get(ref.agentId))!;
    expect((await restored.turns.result(ref.turnId))?.output).toBe('FINAL CHILD ANSWER');
    expect((await restored.getState()).scope?.readOnlyTools).toBe(true);
    expect(h.childRequests()).toBe(12);
  });

  it('正常 CALL 等待子任务期间触发 recoverObservations 不会并发重入同一 Effect', async () => {
    const h = await setup({ toolDelegates: true });
    await vi.waitFor(async () =>
      expect((await h.parent.turns.get(h.parentTurn.turnId))?.status).toBe('completed'),
    );
    const parentEvents = await h.parent.turns.events(h.parentTurn.turnId);
    // 正常执行收束的 CALL 不应产生 effect.resumed(kind: 'observation')
    expect(parentEvents.some((e) => e.type === 'effect.resumed')).toBe(false);
    expect(parentEvents.filter((e) => e.type === 'effect.completed')).toHaveLength(3);
    expect(h.childRequests()).toBe(1);
  });

  it('排队中的 delegate 在准入前取消或超时后不会迟到启动子任务', async () => {
    const base = new MemoryAgentJournal();
    const gate = deferred();
    let blockedFirst = false;
    const journal: AgentJournal = {
      ids: () => base.ids(),
      read: (...args) => base.read(...args),
      append: async (input) => {
        if (
          !blockedFirst &&
          input.agentId.startsWith('sub-') &&
          input.drafts.some((d) => d.event.type === 'agent.created')
        ) {
          blockedFirst = true;
          await gate.promise;
        }
        return base.append(input);
      },
    };
    const h = await setup({ journal, execution: { observationTimeoutMs: 5_000 } });
    try {
      const first = h.app.agents.delegate(h.request('first'));
      await vi.waitFor(() => expect(blockedFirst).toBe(true));

      const controller = new AbortController();
      const second = h.app.agents.delegate(h.request('second'), { signal: controller.signal });
      controller.abort();
      await expect(second).rejects.toMatchObject({ code: 'ABORTED' });

      gate.release();
      const firstRef = await first;
      await (await h.app.agents.get(firstRef.agentId))!.observe(firstRef.turnId);
      // 只有 first 被创建，second 未迟到启动
      expect(await h.app.agents.list({ parent: h.parentTurn })).toHaveLength(1);
      expect(h.childRequests()).toBe(1);
    } finally {
      gate.release();
    }
  });

  it('受委托 Agent 禁止通过 send/followUp/steer/configureExecution 执行 allocation 之外的任务', async () => {
    const h = await setup();
    const ref = await h.app.agents.delegate(h.request());
    const child = (await h.app.agents.get(ref.agentId))!;
    await child.observe(ref.turnId);

    await expect(child.send('extra', { requestId: 'extra-send' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(child.followUp('extra', { requestId: 'extra-follow' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(child.steer('extra', { requestId: 'extra-steer' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(
      h.app.agents.configureExecution(ref.agentId, {
        expectedRevision: 0,
        workspaceAccess: 'edit',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('受委托 Agent 权限同构', () => {
  it('父 Turn 启用 Shell（full）时，子 Agent 继承 allowShell 与 commandMode 并可直接执行命令', async () => {
    let shellCalls = 0;
    let childSteps = 0;
    const h = await setup({
      sendOptions: { allowShell: true, commandMode: 'full' },
      providers: [
        provider('cmd', {
          bash: tool({
            description: 'Run shell',
            execution: 'shell',
            inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            invoke: async () => {
              shellCalls += 1;
              return { output: 'shell-ok' };
            },
          }),
        }),
      ],
      child: async (effect) => {
        childSteps += 1;
        if (childSteps === 1) {
          expect(effect.tools?.some((t) => t.name === 'cmd_bash')).toBe(true);
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'sh-1', name: 'cmd_bash', input: { command: 'echo ok' } }],
          };
        }
        const toolMsg = effect.messages.find((m) => m.role === 'tool');
        return { content: `done:${toolMsg?.content ?? ''}` };
      },
    });

    const ref = await h.app.agents.delegate(h.request('shell-full'));
    const child = (await h.app.agents.get(ref.agentId))!;
    const result = await child.observe(ref.turnId);
    expect((await child.turns.get(ref.turnId))?.status).toBe('completed');
    expect(result.output).toContain('shell-ok');
    expect(shellCalls).toBe(1);
    const childState = await child.getState();
    expect(childState.owner?.allowShell).toBe(true);
    expect(childState.owner?.commandMode).toBe('full');
  });

  it('父 Turn 启用 Shell（ask）且已单条批准命令时，子 Agent 仍需独立人工审批（不继承 commandApproved）', async () => {
    let parentShellCalls = 0;
    let childShellCalls = 0;
    let parentStep = 0;
    let childStep = 0;
    const h = await setup({
      sendOptions: { allowShell: true, commandMode: 'ask' },
      providers: [
        provider('cmd', {
          bash: tool({
            description: 'Run shell',
            execution: 'shell',
            inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            invoke: async (input) => {
              const cmd = (input as { command?: string }).command ?? '';
              if (cmd === 'parent-cmd') parentShellCalls += 1;
              else childShellCalls += 1;
              return { output: `ran:${cmd}` };
            },
          }),
        }),
      ],
      parent: async (_effect) => {
        parentStep += 1;
        if (parentStep === 1) {
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'p-sh', name: 'cmd_bash', input: { command: 'parent-cmd' } }],
          };
        }
        if (parentStep === 2) {
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'p-ask', name: 'human_ask', input: {} }],
          };
        }
        return { content: 'parent done' };
      },
      child: async () => {
        childStep += 1;
        if (childStep === 1) {
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'c-sh', name: 'cmd_bash', input: { command: 'child-cmd' } }],
          };
        }
        return { content: 'child-approved-done' };
      },
    });

    // 父 Turn 首次执行命令需人工批准（得到单条 commandApproved，随后进入 human_ask 等待）
    await vi.waitFor(async () =>
      expect((await h.parent.getState()).activeTurn?.pending).toMatchObject({
        kind: 'human',
        purpose: 'command',
      }),
    );
    const parentPending = (await h.parent.getState()).activeTurn!.pending!;
    const pToken = await h.app.agents.issueHumanToken(h.parent.id, {
      turnId: h.parentTurn.turnId,
      effectId: parentPending.effectId,
    });
    await h.app.agents.reply(h.parent.id, {
      turnId: h.parentTurn.turnId,
      effectId: parentPending.effectId,
      token: pToken.token,
      approved: true,
      response: '',
    });
    await vi.waitFor(() => expect(parentShellCalls).toBe(1));
    await vi.waitFor(async () =>
      expect((await h.parent.getState()).activeTurn?.pending).toMatchObject({
        kind: 'human',
      }),
    );

    // 委托子 Agent：继承 allowShell: true, commandMode: 'ask'，但不能跳过自己的审批
    const ref = await h.app.agents.delegate(h.request('shell-ask'));
    const child = (await h.app.agents.get(ref.agentId))!;
    await vi.waitFor(async () =>
      expect((await child.getState()).activeTurn?.pending).toMatchObject({
        kind: 'human',
        purpose: 'command',
      }),
    );
    expect(childShellCalls).toBe(0);

    const childPending = (await child.getState()).activeTurn!.pending!;
    const cToken = await h.app.agents.issueHumanToken(child.id, {
      turnId: ref.turnId,
      effectId: childPending.effectId,
    });
    await h.app.agents.reply(child.id, {
      turnId: ref.turnId,
      effectId: childPending.effectId,
      token: cToken.token,
      approved: true,
      response: '',
    });

    const result = await child.observe(ref.turnId);
    expect((await child.turns.get(ref.turnId))?.status).toBe('completed');
    expect(result.output).toBe('child-approved-done');
    expect(childShellCalls).toBe(1);
  });

  it('父 Agent 拥有可写工作区时，子 Agent 继承可写工作区与工具写入能力', async () => {
    let writeCalls = 0;
    let childStep = 0;
    const h = await setup({
      workspace: { cwd: process.cwd(), access: 'edit' },
      providers: [
        provider('fs', {
          write: tool({
            description: 'Write file',
            execution: 'write',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            invoke: async () => {
              writeCalls += 1;
              return { written: true };
            },
          }),
        }),
      ],
      child: async (effect) => {
        childStep += 1;
        if (childStep === 1) {
          expect(effect.tools?.some((t) => t.name === 'fs_write')).toBe(true);
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'w-1', name: 'fs_write', input: { path: 'a.txt' } }],
          };
        }
        return { content: 'write-ok' };
      },
    });

    const ref = await h.app.agents.delegate(h.request('workspace-edit'));
    const child = (await h.app.agents.get(ref.agentId))!;
    const result = await child.observe(ref.turnId);
    expect((await child.turns.get(ref.turnId))?.status).toBe('completed');
    expect(result.output).toBe('write-ok');
    expect(writeCalls).toBe(1);
    const childState = await child.getState();
    expect(childState.workspace).toEqual({ cwd: process.cwd(), access: 'edit' });
    expect(childState.scope?.readOnlyTools).toBe(false);
  });

  it('父 Turn 无 Shell 或父 Agent 只读时，子 Agent 无法执行 Shell 或写文件且不可提权', async () => {
    let shellCalls = 0;
    let writeCalls = 0;
    let childStep = 0;
    const hold = deferred();
    cleanups.push(async () => hold.release());
    const h = await setup({
      toolDelegates: true,
      scope: { readOnlyTools: true },
      workspace: { cwd: process.cwd(), access: 'read' },
      sendOptions: { allowShell: false, commandMode: 'ask' },
      providers: [
        provider('cmd', {
          bash: tool({
            description: 'Run shell',
            execution: 'shell',
            inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            invoke: async () => {
              shellCalls += 1;
              return { output: 'should-not-run' };
            },
          }),
        }),
        provider('fs', {
          write: tool({
            description: 'Write file',
            execution: 'write',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            invoke: async () => {
              writeCalls += 1;
              return { written: true };
            },
          }),
        }),
      ],
      parent: async () => {
        await hold.promise;
        return { content: 'parent done' };
      },
      child: async (effect) => {
        childStep += 1;
        expect(effect.tools?.some((t) => t.name === 'cmd_bash')).toBe(false);
        expect(effect.tools?.some((t) => t.name === 'fs_write')).toBe(false);
        if (childStep === 1) {
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'w-try', name: 'fs_write', input: { path: 'a.txt' } }],
          };
        }
        const toolMsg = effect.messages.find((m) => m.role === 'tool');
        return { content: `blocked:${toolMsg?.content ?? ''}` };
      },
    });

    const ref = await h.app.agents.delegate({
      ...h.request('no-escalate'),
      scope: { readOnlyTools: false },
    });
    const child = (await h.app.agents.get(ref.agentId))!;
    await child.observe(ref.turnId);
    expect((await child.turns.get(ref.turnId))?.status).toBe('completed');
    expect(shellCalls).toBe(0);
    expect(writeCalls).toBe(0);
    const childState = await child.getState();
    expect(childState.scope?.readOnlyTools).toBe(true);
    expect(childState.workspace).toEqual({ cwd: process.cwd(), access: 'read' });
    expect(childState.owner?.allowShell).toBe(false);
    expect(childState.owner?.commandMode).toBe('ask');
    hold.release();
  });

  it('普通 Agent 不可伪造 InputSource.kind=agent 提权，模型传参也无法绕过父授权', async () => {
    let parentToolResult = '';
    const h = await setup({
      toolDelegates: true,
      sendOptions: { allowShell: false, commandMode: 'ask' },
      parent: async (effect) => {
        const toolMsg = effect.messages.find((m) => m.role === 'tool');
        if (toolMsg) {
          parentToolResult = toolMsg.content;
          return { content: 'parent-finished' };
        }
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'call-del',
              name: 'subagent_delegate',
              input: {
                tasks: [{ title: '任务', task: 'work' }],
                allowShell: true,
                commandMode: 'full',
              },
            },
          ],
        };
      },
    });

    await vi.waitFor(async () =>
      expect((await h.parent.turns.get(h.parentTurn.turnId))?.status).toBe('completed'),
    );
    expect(parentToolResult).toContain('unrecognized_keys');
    expect(await h.app.agents.list({ parent: h.parentTurn })).toHaveLength(0);

    // 普通 Agent 不允许以 source.kind='agent' 提交 allowShell 或非 ask commandMode
    const ordinary = await h.app.agents.create({ id: 'ordinary', instructions: 'Run' });
    await expect(
      ordinary.send('forge', {
        allowShell: true,
        commandMode: 'full',
        source: { kind: 'agent', agentId: 'fake-parent' },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('重启恢复与幂等重入保持继承的 allowShell 与 commandMode 不变', async () => {
    const h = await setup({
      sendOptions: { allowShell: true, commandMode: 'auto' },
    });
    const req = h.request('persist-perm');
    const ref = await h.app.agents.delegate(req);
    const child = (await h.app.agents.get(ref.agentId))!;
    await child.observe(ref.turnId);

    await h.restart();
    const restored = (await h.app.agents.get(ref.agentId))!;
    const restoredState = await restored.getState();
    expect(restoredState.owner?.allowShell).toBe(true);
    expect(restoredState.owner?.commandMode).toBe('auto');

    // 幂等重入返回同一任务且不重新执行推理
    const reentered = await h.app.agents.delegate(req);
    expect(reentered).toEqual(ref);
    expect(h.childRequests()).toBe(1);
  });

  it('默认不限制推理步数且不在父子间切割，显式配置时独立生效', async () => {
    const h = await setup({
      providers: [
        {
          id: 'fs',
          create: () =>
            provider('fs', {
              read: tool({
                description: 'read',
                execution: 'read',
                inputSchema: { type: 'object' },
                invoke: async () => 'ok',
              }),
            }),
        },
      ],
      child: async (req) => {
        const step = req.messages.filter((m) => m.role === 'assistant').length + 1;
        return step >= 6
          ? { content: `done-${step}` }
          : {
              content: '',
              stopReason: 'toolUse',
              toolCalls: [{ id: `tc-${step}`, name: 'fs_read', input: {} }],
            };
      },
    });

    // 默认策略下并发委托 3 个子任务，均不继承或切割步数上限，各自跑满 6 步完成
    const refs = await Promise.all([
      h.app.agents.delegate({ ...h.request('s1'), input: 'task-1' }),
      h.app.agents.delegate({ ...h.request('s2'), input: 'task-2' }),
      h.app.agents.delegate({ ...h.request('s3'), input: 'task-3' }),
    ]);
    for (const ref of refs) {
      const child = (await h.app.agents.get(ref.agentId))!;
      const state = await child.getState();
      expect(state.owner?.limits.maxInferenceSteps).toBeUndefined();
      const outcome = await child.observe(ref.turnId);
      expect(outcome.stats.status).toBe('completed');
      expect(outcome.stats.inferenceSteps).toBe(6);
    }

    // 显式指定单子任务 maxInferenceSteps 时独立受限，不受父 Turn 步数切割影响
    const limitedRef = await h.app.agents.delegate({
      ...h.request('limited'),
      input: 'task-limited',
      limits: { maxInferenceSteps: 2 },
    });
    const limitedChild = (await h.app.agents.get(limitedRef.agentId))!;
    const limitedOutcome = await limitedChild.observe(limitedRef.turnId);
    expect(limitedOutcome.stats.status).toBe('failed');
    expect(limitedOutcome.stats.inferenceSteps).toBe(2);
  });
});
