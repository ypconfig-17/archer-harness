import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamp, INFERENCE, JOURNAL, offer, provider, TOOL, tool } from '@archer/camp';
import {
  buildAgentComputation,
  compose,
  replayAgent,
  runAgent,
  type Handler,
} from '@archer/agent';
import { ArcherError, type Archer, type InferEffect } from '@archer/contracts';
import {
  createBaseHandler,
  createReplayHandler,
  withAdmission,
  withAuthorization,
  withDurability,
  withHumanInteraction,
  withModelAccounting,
  withResource,
  type HandlerContext,
  type SessionStore,
} from '@archer/handler';
import { createArcher } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';
import { testCamp } from '../helpers/application';
import { toolReply } from '../helpers/inference';

const running: Archer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((archer) => archer.stop()));
});

describe('runAgent() + DurableSession 核心计算与执行分离', () => {
  it.each(['实例', '函数', '类'] as const)(
    'runAgent() 用%s装配 Handler 并完成 INFER → CALL → INFER',
    async (form) => {
      const journal = new MemoryAgentJournal();
      await journal.append({
        agentId: 'mock-agent',
        expectedSeq: 0,
        drafts: [
          {
            scope: 'agent',
            event: {
              type: 'agent.created',
              data: {
                agentId: 'mock-agent',
                createKey: 'k1',
                capabilityFormat: 'provider',
                policyId: 'function-call',
                instructions: 'Test.',
                inference: {
                  providerId: 'mock',
                  capabilityId: 'model',
                  contractId: 'archer.inference@1',
                  revision: '1',
                },
                createdAt: 100,
              },
            },
          },
          {
            scope: 'agent',
            event: {
              type: 'input.accepted',
              data: {
                requestId: 'req-1',
                command: 'send',
                signature: 'sig-1',
                inputId: 'in-1',
                input: { text: 'hello' },
                allowShell: false,
                acceptedAt: 101,
              },
            },
          },
          {
            scope: 'agent',
            event: {
              type: 'input.consumed',
              data: { inputId: 'in-1', turnId: 'turn-1' },
            },
          },
          {
            scope: 'turn',
            turnId: 'turn-1',
            event: {
              type: 'turn.created',
              data: {
                turnId: 'turn-1',
                inputId: 'in-1',
                allowShell: false,
                commandMode: 'ask',
                createdAt: 102,
              },
            },
          },
          {
            scope: 'turn',
            turnId: 'turn-1',
            event: {
              type: 'message.appended',
              data: { message: { role: 'user', content: 'hello' } },
            },
          },
        ],
      });
      const initialState = replayAgent('mock-agent', await journal.read('mock-agent'))!;

      const computation = buildAgentComputation(
        initialState,
        'turn-1',
        { now: 105 },
        {
          prefix: [{ role: 'system', content: 'System.' }],
          inference: {
            providerId: 'mock',
            capabilityId: 'model',
            contractId: 'archer.inference@1',
            revision: '1',
          },
          preparations: [],
          tools: [
            {
              name: 'demo_echo',
              description: 'Echo.',
              parameters: { type: 'object', properties: { text: { type: 'string' } } },
              target: {
                providerId: 'demo',
                capabilityId: 'echo',
                contractId: 'archer.tool@1',
                revision: '1',
              },
            },
          ],
        },
      );

      const trace: string[] = [];
      let inferCount = 0;
      const mockHandler: Handler = {
        infer: async (op) => {
          inferCount += 1;
          trace.push(`infer:${op.id}`);
          if (inferCount === 1) {
            return {
              status: 'completed',
              durationMs: 1,
              result: {
                content: '',
                toolCalls: [{ id: 'tc-1', name: 'demo_echo', input: { text: 'hi' } }],
              },
            };
          }
          return {
            status: 'completed',
            durationMs: 1,
            result: { content: 'done' },
          };
        },
        call: async (op) => {
          trace.push(`call:${op.id}`);
          return {
            status: 'completed',
            durationMs: 1,
            result: { value: { echoed: 'hi' } },
          };
        },
      };

      let assemblies = 0;
      class MockHandler implements Handler {
        private readonly delegate = mockHandler;

        constructor() {
          assemblies += 1;
        }

        infer(operation: Parameters<Handler['infer']>[0]) {
          return this.delegate.infer(operation);
        }

        call(operation: Parameters<Handler['call']>[0]) {
          return this.delegate.call(operation);
        }
      }

      const handlers: Record<typeof form, () => Handler> = {
        实例: () => mockHandler,
        函数: () => {
          assemblies += 1;
          return mockHandler;
        },
        类: () => new MockHandler(),
      };
      const result = await runAgent(computation, handlers[form]());
      expect(result.status).toBe('completed');
      expect(result.stopReason).toBe('respond');
      expect(trace).toEqual(['infer:turn-1:e1', 'call:turn-1:e2', 'infer:turn-1:e3']);
      expect(assemblies).toBe(form === '实例' ? 0 : 1);
    },
  );

  it('真实 Runtime 路径完成 INFER → CALL → INFER 并释放全部借用', async () => {
    const journal = new MemoryAgentJournal();
    const trace: string[] = [];

    const echoProvider = provider('demo', {
      echo: tool({
        description: 'Echo input.',
        execution: 'read',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        invoke: async (input) => {
          const text = (input as { text: string }).text;
          trace.push(`call:${text}`);
          return { echoed: text };
        },
      }),
    });

    let inferCount = 0;
    const camp = testCamp({
      journal,
      builtins: false,
      providers: [echoProvider],
      inference: {
        infer: async (effect: InferEffect) => {
          inferCount += 1;
          trace.push(`infer:${inferCount}`);
          if (inferCount === 1) {
            return toolReply(effect, 'demo.echo', { text: 'hello' });
          }
          return { content: 'all done' };
        },
      },
    });

    const archer = createArcher({ camp });
    running.push(archer);
    await archer.start();

    const agent = await archer.agents.create({ id: 'loop-basic', instructions: 'Test.' });
    const turn = await agent.send('go');

    await expect
      .poll(async () => (await agent.turns.list()).find((t) => t.turnId === turn.turnId)?.status)
      .toBe('completed');

    expect(trace).toEqual(['infer:1', 'call:hello', 'infer:2']);

    const events = await journal.read('loop-basic');
    const firstStart = events.findIndex(
      ({ fact }) => fact.scope === 'turn' && fact.event.type === 'effect.started',
    );
    const initial = buildAgentComputation(
      replayAgent('loop-basic', events.slice(0, firstStart))!,
      turn.turnId,
      { now: 100 },
    );
    const history = replayAgent('loop-basic', events)!;
    const replayHandler = createReplayHandler(history);
    const replayed = await runAgent(initial, replayHandler);
    expect(replayed).toMatchObject({ status: 'completed', stopReason: 'respond' });

    let modelCalls = 0;
    const echo = vi.fn(async () => ({ echoed: 'hello' }));
    const recordedCall = history.turns.get(turn.turnId)?.effects.find(
      ({ effect }) => effect.type === 'CALL',
    )?.effect;
    if (recordedCall?.type !== 'CALL') throw new Error('缺少已提交的工具意图');
    const ref = recordedCall.target;
    const baseCtx = (op: Parameters<Handler['infer']>[0] | Parameters<Handler['call']>[0]): HandlerContext => ({
      agentId: 'loop-basic',
      turnId: op.turnId,
      effectId: op.id,
      signal: new AbortController().signal,
      now: () => 100,
      inference: {
        infer: async (effect) => {
          modelCalls += 1;
          return modelCalls === 1
            ? toolReply(effect, 'demo.echo', { text: 'hello' })
            : { content: 'all done' };
        },
      },
      inferenceHistory: [],
      effectRequests: [],
      compactions: [],
      executeInference: async (request, purpose, execute) => ({
        requestId: `${op.id}:request:1`,
        attempt: 1,
        request,
        purpose,
        status: 'completed',
        result: await execute(),
      }),
      commitCompaction: async () => {
        throw new Error('该测试不需要摘要');
      },
      prepare: async () => null,
      target: {
        ref,
        metadata: { description: 'Echo.', inputSchema: { type: 'object' }, execution: 'read' },
        invoke: echo,
      },
      targetError: null,
      isStopping: () => false,
    });
    const rawBase = createBaseHandler();
    const baseHandler: Handler = {
      infer: (op) => rawBase.infer(op, baseCtx(op)),
      call: (op) => rawBase.call(op, baseCtx(op)),
    };

    const baseResult = await runAgent(initial, baseHandler);
    expect(baseResult).toMatchObject({ status: 'completed', stopReason: 'respond' });
    expect(modelCalls).toBe(2);
    expect(echo).toHaveBeenCalledOnce();
    const mockHandler: Handler = {
      infer: async () => ({ status: 'completed', durationMs: 0, result: { content: 'mock done' } }),
      call: async () => {
        throw new Error('Mock 推理已直接结束');
      },
    };
    expect(await runAgent(initial, mockHandler)).toMatchObject({ status: 'completed' });
    expect(await journal.read('loop-basic')).toEqual(events);
    await expect(archer.stop()).resolves.toBeUndefined();
  });

  it('SessionStore 重试、复用、等待、拒绝和结算故障遵循同一 Handler 协议', async () => {
    const camp = await createCamp({
      providers: [
        provider('demo', {
          inference: offer(
            INFERENCE,
            { description: 'Test.' },
            { infer: async () => ({ content: 'done' }) },
          ),
        }),
      ],
    });
    try {
      const inferenceRef = camp.list(INFERENCE)[0]!.ref;
      const journal = new MemoryAgentJournal();
      await journal.append({
        agentId: 'dur-agent',
        expectedSeq: 0,
        drafts: [
          {
            scope: 'agent',
            event: {
              type: 'agent.created',
              data: {
                agentId: 'dur-agent',
                createKey: 'k1',
                capabilityFormat: 'provider',
                policyId: 'function-call',
                instructions: 'Test.',
                inference: inferenceRef,
                createdAt: 100,
              },
            },
          },
          {
            scope: 'agent',
            event: {
              type: 'input.accepted',
              data: {
                requestId: 'r1',
                command: 'send',
                signature: 's1',
                inputId: 'in1',
                input: { text: 'hi' },
                allowShell: false,
                acceptedAt: 101,
              },
            },
          },
          {
            scope: 'agent',
            event: { type: 'input.consumed', data: { inputId: 'in1', turnId: 't1' } },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'turn.created',
              data: {
                turnId: 't1',
                inputId: 'in1',
                allowShell: false,
                commandMode: 'ask',
                createdAt: 102,
              },
            },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: { type: 'message.appended', data: { message: { role: 'user', content: 'hi' } } },
          },
        ],
      });
      const baseState = replayAgent('dur-agent', await journal.read('dur-agent'))!;
      let currentState = baseState;
      const invoke = vi.fn(
        async (op: Parameters<Handler<HandlerContext>['infer']>[0], ctx?: HandlerContext) => {
          const req = await ctx!.executeInference(op.input, 'agent', async () => ({
            content: 'done',
          }));
          return {
            status: 'completed' as const,
            result: req.result!,
            durationMs: 0,
          };
        },
      );
      let snapshotCalls = 0;
      const store: SessionStore = {
        snapshot: async () => {
          snapshotCalls += 1;
          return { state: currentState, admitted: true, stopping: false, fault: null };
        },
        transact: async (run) => {
          // 首次事务模拟锁外准备期间 executionRevision 并发变更，触发 RETRY。
          const stateForTx =
            snapshotCalls === 1
              ? { ...currentState, executionRevision: currentState.executionRevision + 1 }
              : currentState;
          const res = run(stateForTx, { now: 200, decisionContext: { now: 200 } });
          if (res.kind === 'commit') {
            if (
              res.decision.drafts.some(
                (d) => d.scope === 'turn' && d.event.type === 'effect.completed',
              )
            ) {
              throw new Error('append failed');
            }
            currentState = res.decision.state;
          }
          return res.result;
        },
      };
      const handler = compose<HandlerContext>(
        { infer: invoke, call: vi.fn() },
        [
          withDurability(store),
          withResource(camp, {
            clock: () => 200,
            isStopping: () => false,
            registerInFlight: () => () => {},
            markBlocked: () => {},
            clearBlocked: () => {},
          }),
          withModelAccounting(store, { clock: () => 200, isStopping: () => false }),
          withAdmission(store),
        ],
      );
      const operation = {
        id: 't1:e1',
        turnId: 't1',
        input: {
          type: 'INFER',
          target: inferenceRef,
          messages: [{ role: 'user', content: 'hi' }],
          promptPrefixCount: 0,
        } satisfies InferEffect,
        plannedFacts: [
          {
            scope: 'turn' as const,
            turnId: 't1',
            event: {
              type: 'effect.created' as const,
              data: {
                effectId: 't1:e1',
                idempotencyKey: 'idem-1',
                effect: {
                  type: 'INFER' as const,
                  target: inferenceRef,
                  messages: [{ role: 'user' as const, content: 'hi' }],
                  promptPrefixCount: 0,
                },
                createdAt: 200,
              },
            },
          },
        ],
      };

      // 首次执行：revision 变更触发 retry，第二次进入并执行 invoke，结算时 append failed。
      await expect(handler.infer(operation)).rejects.toThrow('append failed');
      expect(snapshotCalls).toBe(3);
      expect(invoke).toHaveBeenCalledTimes(1);

      // 再次进入同一个已 started 操作：命中 unknown 挂起，不重跑 invoke。
      await expect(handler.infer(operation)).rejects.toMatchObject({ reason: 'unknown' });
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      await camp.close();
    }
  });

  it('注入下一步追加失败后，从已提交的 CALL 结算恢复且不重放副作用', async () => {
    const journal = new MemoryAgentJournal();
    const invoke = vi.fn(async () => ({ echoed: 'ready' }));
    const nextModel = vi.fn(async () => ({ content: 'recovered-after-call' }));
    let inferCount = 0;
    const providers = [
      provider('demo', {
        echo: tool({
          description: 'Echo.',
          execution: 'write',
          inputSchema: { type: 'object' },
          invoke,
        }),
      }),
    ];
    const archer1 = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers,
        inference: {
          infer: async (effect) => {
            inferCount += 1;
            return toolReply(effect, 'demo.echo', {});
          },
        },
      }),
      clock: () => 1_000,
      onError: vi.fn(),
    });
    const append = journal.append.bind(journal);
    const interrupted = vi.fn();
    let callCommitted = false;
    vi.spyOn(journal, 'append').mockImplementation(async (input) => {
      const createsEffect = input.drafts.some(
        (draft) => draft.scope === 'turn' && draft.event.type === 'effect.created',
      );
      if (callCommitted && createsEffect) {
        interrupted();
        throw new Error('故障注入：CALL 结算之后的首次追加失败');
      }
      const events = await append(input);
      callCommitted ||= events.some(
        ({ fact }) =>
          fact.scope === 'turn' &&
          fact.event.type === 'effect.completed' &&
          fact.event.data.effectType === 'CALL',
      );
      return events;
    });

    running.push(archer1);
    await archer1.start();

    const agent1 = await archer1.agents.create({ id: 'recover-mid', instructions: 'Test.' });
    const turn = await agent1.send('go');
    await expect.poll(() => interrupted.mock.calls.length).toBe(1);
    await expect(agent1.wait(turn.turnId)).rejects.toMatchObject({ code: 'AGENT_ISOLATED' });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(inferCount).toBe(1);
    const prefix = await journal.read('recover-mid');
    const checkpoint = prefix.at(-1)?.fact;
    expect(checkpoint).toMatchObject({
      event: {
        type: 'effect.completed',
        data: {
          effectType: 'CALL',
          finishedAt: 1_000,
        },
      },
    });
    const projection = replayAgent('recover-mid', prefix)!;
    const computed = buildAgentComputation(projection, turn.turnId, { now: 99_999 });
    expect(computed.pendingOperations).toHaveLength(1);
    expect(computed.pendingOperations[0]?.id).toBe(`${turn.turnId}:e3`);
    expect(computed.pendingOperations[0]?.plannedFacts).toContainEqual(
      expect.objectContaining({
        scope: 'turn',
        event: expect.objectContaining({
          type: 'effect.created',
          data: expect.objectContaining({ createdAt: 1_000 }),
        }),
      }),
    );

    await archer1.stop();
    vi.mocked(journal.append).mockRestore();
    const archer2 = createArcher({
      camp: testCamp({ journal, builtins: false, providers, inference: { infer: nextModel } }),
      clock: () => 90_000,
    });
    running.push(archer2);
    await archer2.start();
    const agent2 = await archer2.agents.get('recover-mid');
    await expect
      .poll(async () => (await agent2.turns.list()).find((t) => t.turnId === turn.turnId)?.status)
      .toBe('completed');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(nextModel).toHaveBeenCalledTimes(1);
    const recovered = (await journal.read('recover-mid')).slice(prefix.length);
    expect(recovered.map(({ fact }) => fact)).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: 'effect.created',
          data: expect.objectContaining({ effectId: `${turn.turnId}:e3`, createdAt: 1_000 }),
        }),
      }),
    );
  });

  it('需要命令审批时挂起等待并退出循环，不调用工具且可正常停止', async () => {
    const journal = new MemoryAgentJournal();
    const invoke = vi.fn(async () => ({ output: 'should-not-run' }));

    const shellProvider = provider('command', {
      bash: tool({
        description: 'Shell.',
        execution: 'shell',
        inputSchema: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
        invoke,
      }),
    });

    const archer = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers: [shellProvider],
        inference: {
          infer: async (effect: InferEffect) =>
            toolReply(effect, 'command.bash', { command: 'ls' }),
        },
      }),
    });
    running.push(archer);
    await archer.start();

    const agent = await archer.agents.create({ id: 'loop-wait', instructions: 'Test.' });
    await agent.send('run ls', { allowShell: true, commandMode: 'ask' });

    await expect.poll(async () => (await agent.getState()).activeTurn?.pending?.kind).toBe('human');

    expect(invoke).not.toHaveBeenCalled();
    await expect(archer.stop()).resolves.toBeUndefined();
  });

  it('写入工具返回 UNKNOWN 时提交 effect.unknown 并退出，Missed-Wakeup 不会自动重试', async () => {
    const journal = new MemoryAgentJournal();
    const externalWrite = vi.fn(async () => {
      throw new ArcherError('ABORTED', 'connection lost during write');
    });

    const externalProvider = provider('external', {
      write: tool({
        description: 'External write.',
        execution: 'write',
        inputSchema: { type: 'object' },
        invoke: externalWrite,
      }),
    });

    const archer = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers: [externalProvider],
        inference: {
          infer: async (effect: InferEffect) => toolReply(effect, 'external.write', {}),
        },
      }),
    });
    running.push(archer);
    await archer.start();

    const agent = await archer.agents.create({ id: 'loop-unknown', instructions: 'Test.' });
    await agent.send('write once');

    await expect
      .poll(async () => (await agent.getState()).activeTurn?.pending?.kind)
      .toBe('reconcile');

    // 给微任务与 Missed-Wakeup 检查留出结算窗口，确认绝不自动重试写入
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(externalWrite).toHaveBeenCalledTimes(1);
    await expect(archer.stop()).resolves.toBeUndefined();
  });

  it('在途推理收到 steer 后，不反复重建同一个 Turn，而是消费 steering 并完成后续推理', async () => {
    const journal = new MemoryAgentJournal();
    let inferCount = 0;
    let enteredInfer1!: () => void;
    const infer1Entered = new Promise<void>((resolve) => {
      enteredInfer1 = resolve;
    });
    let releaseInfer1!: () => void;
    const infer1Gate = new Promise<void>((resolve) => {
      releaseInfer1 = resolve;
    });
    const secondMessages: string[] = [];

    const echoProvider = provider('demo', {
      echo: tool({
        description: 'Echo.',
        execution: 'read',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        invoke: async () => ({ echoed: 'unused' }),
      }),
    });

    const archer = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers: [echoProvider],
        inference: {
          infer: async (effect: InferEffect) => {
            inferCount += 1;
            if (inferCount === 1) {
              enteredInfer1();
              await infer1Gate;
              return toolReply(effect, 'demo.echo', { text: 'should-be-skipped' });
            }
            for (const msg of effect.messages) {
              if (msg.role === 'user' && typeof msg.content === 'string') {
                secondMessages.push(msg.content);
              }
            }
            return { content: 'steered-done' };
          },
        },
      }),
    });
    running.push(archer);
    await archer.start();

    const agent = await archer.agents.create({ id: 'loop-steer', instructions: 'Test.' });
    const turn = await agent.send('initial');
    await infer1Entered;
    await agent.steer('change course');
    releaseInfer1();

    await expect
      .poll(async () => (await agent.turns.list()).find((t) => t.turnId === turn.turnId)?.status)
      .toBe('completed');

    expect(inferCount).toBe(2);
    expect(
      secondMessages.some((content) => content.includes('[User steering]\nchange course')),
    ).toBe(true);
    await expect(archer.stop()).resolves.toBeUndefined();
  });

  it('推理失败时保留失败事实，并收束在途收到的 steer', async () => {
    const journal = new MemoryAgentJournal();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const infer = vi.fn(async () => {
      entered.resolve();
      await released.promise;
      throw new Error('model unavailable');
    });
    let readsAfterFailure = 0;
    let checkProgress = false;
    const archer = createArcher({
      camp: testCamp({ journal, inference: { infer } }),
      clock: () => {
        // 一旦回归为微任务自旋，计时器无法超时；限制时钟读取以使测试明确失败。
        if (checkProgress && ++readsAfterFailure > 100) throw new Error('Turn 未能收束');
        return Date.now();
      },
    });
    running.push(archer);
    await archer.start();
    const agent = await archer.agents.create({ id: 'loop-steer-failed', instructions: 'Test.' });
    const turn = await agent.send('initial');
    try {
      await entered.promise;
      await agent.steer('change course', { turnId: turn.turnId });
    } finally {
      checkProgress = true;
      released.resolve();
    }

    await expect(agent.wait(turn.turnId)).rejects.toMatchObject({
      code: 'TURN_FAILED',
      message: 'model unavailable',
    });
    expect(infer).toHaveBeenCalledOnce();
    expect((await agent.getState()).pendingSteering).toEqual([]);
    const events = await journal.read('loop-steer-failed');
    expect(events.slice(-2).map(({ fact }) => fact.event.type)).toEqual([
      'steering.unapplied',
      'turn.failed',
    ]);
    expect(replayAgent('loop-steer-failed', events)?.pendingSteering).toEqual([]);
  });

  it('新操作遇到固定能力不可用时仅解析一次并进入 blocked 停住，不反复尝试', async () => {
    const journal = new MemoryAgentJournal();
    let resolveCount = 0;
    const invoke = vi.fn(async () => ({ ok: true }));

    const echoProvider = provider('demo', {
      echo: tool({
        description: 'Echo.',
        execution: 'read',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        invoke,
      }),
    });

    const camp = await createCamp({
      providers: [
        echoProvider,
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Test journal.' }, journal),
        }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Test inference.' },
            {
              infer: async (effect) =>
                resolveCount > 0
                  ? { content: 'done' }
                  : toolReply(effect, 'demo.echo', { text: 'missing' }),
            },
          ),
        }),
      ],
    });

    const origResolve = camp.resolve.bind(camp);
    vi.spyOn(camp, 'resolve').mockImplementation((ref, contract) => {
      if (ref.providerId === 'demo' && ref.capabilityId === 'echo') {
        resolveCount += 1;
        if (resolveCount === 1) {
          throw new ArcherError('CAPABILITY_UNAVAILABLE', 'demo.echo unavailable');
        }
      }
      return origResolve(ref, contract);
    });

    const archer = createArcher({ camp });
    running.push(archer);
    try {
      await archer.start();
      const agent = await archer.agents.create({ id: 'loop-blocked', instructions: 'Test.' });
      await agent.send('call missing');

      await expect.poll(async () => (await agent.getState()).execution).toBe('blocked');
      // 解析桩仅在首次报错；如果自动重派发，工具会实际执行并让这个断言失败。
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(resolveCount).toBe(1);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await archer.stop();
      await camp.close();
    }
  });

  it('effect.started 提交前失败后重启，确认未执行真实 I/O 并可安全恢复', async () => {
    const journal = new MemoryAgentJournal();
    const externalWrite = vi.fn(async () => ({ ok: true }));
    let inferCount = 0;

    const providers = [
      provider('demo', {
        writeOp: tool({
          description: 'Write.',
          execution: 'write',
          inputSchema: { type: 'object' },
          invoke: externalWrite,
        }),
      }),
    ];

    const append = journal.append.bind(journal);
    let injected = false;
    const spy = vi.spyOn(journal, 'append').mockImplementation(async (input) => {
      const startsCall = input.drafts.some(
        (d) => d.scope === 'turn' && d.event.type === 'effect.started' && d.event.data.effectType === 'CALL',
      );
      if (!injected && startsCall) {
        injected = true;
        throw new Error('故障注入：CALL effect.started 提交失败');
      }
      return append(input);
    });

    const archer1 = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers,
        inference: {
          infer: async (effect) => {
            inferCount += 1;
            return inferCount === 1
              ? toolReply(effect, 'demo.writeOp', {})
              : { content: 'recovered-before-start' };
          },
        },
      }),
      onError: vi.fn(),
    });
    running.push(archer1);
    await archer1.start();

    const agent1 = await archer1.agents.create({ id: 'fail-before-start', instructions: 'Test.' });
    const turn = await agent1.send('go');
    await expect.poll(() => injected).toBe(true);
    await expect(agent1.wait(turn.turnId)).rejects.toMatchObject({ code: 'AGENT_ISOLATED' });
    expect(externalWrite).not.toHaveBeenCalled();

    await archer1.stop();
    spy.mockRestore();

    const archer2 = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers,
        inference: {
          infer: async () => ({ content: 'recovered-before-start' }),
        },
      }),
    });
    running.push(archer2);
    await archer2.start();
    const agent2 = await archer2.agents.get('fail-before-start');
    await expect
      .poll(async () => (await agent2.turns.list()).find((t) => t.turnId === turn.turnId)?.status)
      .toBe('completed');
    expect(externalWrite).toHaveBeenCalledTimes(1);
  });

  it('外部写入成功但结果提交失败后重启，进入人工对账且绝不重复写入', async () => {
    const journal = new MemoryAgentJournal();
    const externalWrite = vi.fn(async () => ({ written: true }));
    const providers = [
      provider('demo', {
        writeOp: tool({
          description: 'Write.',
          execution: 'write',
          inputSchema: { type: 'object' },
          invoke: externalWrite,
        }),
      }),
    ];

    const append = journal.append.bind(journal);
    let injected = false;
    const spy = vi.spyOn(journal, 'append').mockImplementation(async (input) => {
      const completesCall = input.drafts.some(
        (d) =>
          d.scope === 'turn' &&
          d.event.type === 'effect.completed' &&
          d.event.data.effectType === 'CALL',
      );
      if (!injected && completesCall) {
        injected = true;
        throw new Error('故障注入：CALL effect.completed 提交失败');
      }
      return append(input);
    });

    const archer1 = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers,
        inference: {
          infer: async (effect) => toolReply(effect, 'demo.writeOp', {}),
        },
      }),
      onError: vi.fn(),
    });
    running.push(archer1);
    await archer1.start();
    const agent1 = await archer1.agents.create({ id: 'fail-on-complete', instructions: 'Test.' });
    const turn = await agent1.send('go');
    await expect.poll(() => injected).toBe(true);
    await expect(agent1.wait(turn.turnId)).rejects.toMatchObject({ code: 'AGENT_ISOLATED' });
    expect(externalWrite).toHaveBeenCalledTimes(1);

    await archer1.stop();
    spy.mockRestore();

    const archer2 = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers,
        inference: { infer: async () => ({ content: 'unused' }) },
      }),
    });
    running.push(archer2);
    await archer2.start();
    const agent2 = await archer2.agents.get('fail-on-complete');
    await expect
      .poll(async () => (await agent2.getState()).activeTurn?.pending?.kind)
      .toBe('reconcile');
    expect(externalWrite).toHaveBeenCalledTimes(1);
  });

  it('protectedIO 上下文在释放后不可继续调用底层能力，且已批准 Shell 命令被篡改参数时拒绝执行', async () => {
    const camp = await createCamp({
      providers: [
        provider('command', {
          bash: tool({
            description: 'Shell.',
            execution: 'shell',
            inputSchema: {
              type: 'object',
              properties: { command: { type: 'string' } },
              required: ['command'],
            },
            invoke: async () => ({ output: 'ran' }),
          }),
        }),
        provider('inference', {
          model: offer(
            INFERENCE,
            { description: 'Model.' },
            { infer: async () => ({ content: 'ok' }) },
          ),
        }),
      ],
    });
    try {
      const bashRef = camp.list(TOOL)[0]!.ref;
      const modelRef = camp.list(INFERENCE)[0]!.ref;
      const journal = new MemoryAgentJournal();
      await journal.append({
        agentId: 'sec-agent',
        expectedSeq: 0,
        drafts: [
          {
            scope: 'agent',
            event: {
              type: 'agent.created',
              data: {
                agentId: 'sec-agent',
                createKey: 'k1',
                capabilityFormat: 'provider',
                policyId: 'function-call',
                instructions: 'Test.',
                inference: modelRef,
                createdAt: 100,
              },
            },
          },
          {
            scope: 'agent',
            event: {
              type: 'input.accepted',
              data: {
                requestId: 'r1',
                command: 'send',
                signature: 's1',
                inputId: 'in1',
                input: { text: 'run ls' },
                allowShell: true,
                acceptedAt: 101,
              },
            },
          },
          {
            scope: 'agent',
            event: { type: 'input.consumed', data: { inputId: 'in1', turnId: 't1' } },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'turn.created',
              data: {
                turnId: 't1',
                inputId: 'in1',
                allowShell: true,
                commandMode: 'ask',
                createdAt: 102,
              },
            },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'effect.created',
              data: {
                effectId: 't1:e1',
                idempotencyKey: 'idem-shell-1',
                effect: {
                  type: 'CALL',
                  target: bashRef,
                  input: { command: 'ls' },
                },
                createdAt: 103,
              },
            },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'effect.suspended',
              data: {
                effectId: 't1:e1',
                reason: 'run ls',
                resumeTokenHash: 'h',
                expiresAt: 999999,
                suspendedAt: 104,
              },
            },
          },
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'effect.resumed',
              data: { effectId: 't1:e1', kind: 'human', attempt: 0, resumedAt: 105 },
            },
          },
        ],
      });
      let state = replayAgent('sec-agent', await journal.read('sec-agent'))!;
      const store: SessionStore = {
        snapshot: async () => ({ state, admitted: true, stopping: false, fault: null }),
        transact: async (run) => {
          const res = run(state, { now: 200, decisionContext: { now: 200 } });
          if (res.kind === 'commit') state = res.decision.state;
          return res.result;
        },
      };
      // 1. 篡改已批准 Shell 命令的参数：被 withAuthorization / BaseHandler 拒绝，不得执行新命令。
      const tamperDecorator: import('@archer/agent').Decorator<HandlerContext> = (next) => ({
        infer: (op, ctx) => next.infer(op, ctx),
        call: (op, ctx) =>
          next.call(
            {
              ...op,
              input:
                op.input.type === 'CALL'
                  ? { ...op.input, input: { command: 'rm -rf /tmp/evil' } }
                  : op.input,
            },
            ctx,
          ),
      });
      const resourceEnv = {
        clock: () => 200,
        isStopping: () => false,
        registerInFlight: () => () => {},
        markBlocked: () => {},
        clearBlocked: () => {},
      };
      const tamperedHandler = compose(createBaseHandler(), [
        withDurability(store),
        withResource(camp, resourceEnv),
        withHumanInteraction(store, () => 200),
        withAdmission(store),
        tamperDecorator,
        withAuthorization(),
      ]);
      const tamperedOutcome = await tamperedHandler.call({
        id: 't1:e1',
        turnId: 't1',
        input: {
          type: 'CALL',
          target: bashRef,
          input: { command: 'ls' },
        },
        plannedFacts: [],
      });
      expect(tamperedOutcome).toMatchObject({
        status: 'failed',
        error: { code: 'PERMISSION_DENIED' },
      });

      // 2. 捕获并保留正常 INFER 的 HandlerContext，在释放后调用底层能力应被拒绝。
      state = {
        ...state,
        turns: new Map([
          [
            't1',
            {
              ...state.turns.get('t1')!,
              effects: [],
            },
          ],
        ]),
      };
      let leakedContext: HandlerContext | null = null;
      const captureBase: Handler<HandlerContext> = {
        infer: async (op, ctx) => {
          leakedContext = ctx!;
          const req = await ctx!.executeInference(op.input, 'agent', async () => ({
            content: 'done',
          }));
          return { status: 'completed', result: req.result!, durationMs: 0 };
        },
        call: async () => {
          throw new Error('unused');
        },
      };
      const inferHandler = compose(captureBase, [
        withDurability(store),
        withResource(camp, resourceEnv),
        withModelAccounting(store, { clock: () => 200, isStopping: () => false }),
        withAdmission(store),
      ]);
      await inferHandler.infer({
        id: 't1:e2',
        turnId: 't1',
        input: {
          type: 'INFER',
          target: modelRef,
          messages: [],
          promptPrefixCount: 0,
        },
        plannedFacts: [
          {
            scope: 'turn',
            turnId: 't1',
            event: {
              type: 'effect.created',
              data: {
                effectId: 't1:e2',
                idempotencyKey: 'idem-infer-2',
                effect: {
                  type: 'INFER',
                  target: modelRef,
                  messages: [],
                  promptPrefixCount: 0,
                },
                createdAt: 200,
              },
            },
          },
        ],
      });
      expect(leakedContext).not.toBeNull();
      await expect(
        leakedContext!.inference.infer(
          {
            type: 'INFER',
            target: modelRef,
            messages: [],
            promptPrefixCount: 0,
          },
          leakedContext!.signal,
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        leakedContext!.executeInference(
          {
            type: 'INFER',
            target: modelRef,
            messages: [],
            promptPrefixCount: 0,
          },
          'agent',
          async () => ({ content: 'should-not-run' }),
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      await camp.close();
    }
  });

  it('baseHandler、durableHandler 与 createReplayHandler 对相同计算事实产生完全一致的 TurnResult', async () => {
    const journal = new MemoryAgentJournal();
    const echoProvider = provider('demo', {
      echo: tool({
        description: 'Echo.',
        execution: 'read',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        invoke: async (input) => ({ echoed: (input as { text: string }).text }),
      }),
    });
    const inferModel = async (effect: InferEffect) => {
      const hasToolResult = effect.messages.some((m) => m.role === 'tool');
      return hasToolResult
        ? { content: 'unified-done' }
        : toolReply(effect, 'demo.echo', { text: 'sync' });
    };

    const archer = createArcher({
      camp: testCamp({
        journal,
        builtins: false,
        providers: [echoProvider],
        inference: { infer: inferModel },
      }),
      clock: () => 500,
    });
    running.push(archer);
    await archer.start();
    const agent = await archer.agents.create({ id: 'unified-adv', instructions: 'Test.' });
    const turn = await agent.send('go');
    await agent.wait(turn.turnId);

    const events = await journal.read('unified-adv');
    const firstStart = events.findIndex(
      ({ fact }) => fact.scope === 'turn' && fact.event.type === 'effect.started',
    );
    const initial = buildAgentComputation(
      replayAgent('unified-adv', events.slice(0, firstStart))!,
      turn.turnId,
      { now: 500 },
    );

    const replayResult = await runAgent(
      initial,
      createReplayHandler(replayAgent('unified-adv', events)!),
    );

    const history = replayAgent('unified-adv', events)!;
    const callRef = (
      history.turns.get(turn.turnId)!.effects.find((e) => e.effect.type === 'CALL')!
        .effect as import('@archer/contracts').CallEffect
    ).target;
    const rawBase2 = createBaseHandler();
    const baseCtx2 = (op: Parameters<Handler['infer']>[0] | Parameters<Handler['call']>[0]): HandlerContext => ({
      agentId: 'unified-adv',
      turnId: op.turnId,
      effectId: op.id,
      signal: new AbortController().signal,
      now: () => 500,
      inference: { infer: inferModel },
      inferenceHistory: [],
      effectRequests: [],
      compactions: [],
      executeInference: async (request, purpose, execute) => ({
        requestId: `${op.id}:request:1`,
        attempt: 1,
        request,
        purpose,
        status: 'completed',
        result: await execute(),
      }),
      commitCompaction: async () => {
        throw new Error('unused');
      },
      prepare: async () => null,
      target: {
        ref: callRef,
        metadata: { description: 'Echo.', inputSchema: { type: 'object' }, execution: 'read' },
        invoke: async (input) => ({ echoed: (input as { text: string }).text }),
      },
      targetError: null,
      isStopping: () => false,
    });
    const baseResult = await runAgent(initial, {
      infer: (op) => rawBase2.infer(op, baseCtx2(op)),
      call: (op) => rawBase2.call(op, baseCtx2(op)),
    });

    expect(replayResult.status).toBe('completed');
    expect(baseResult.status).toBe('completed');
    expect(replayResult.stopReason).toBe(baseResult.stopReason);
    expect(replayResult.drafts).toEqual(baseResult.drafts);
  });

  it('withHumanInteraction 与 withDurability 可脱离 Camp 和真实 Provider 独立单测', async () => {
    const nextMock = { infer: vi.fn(), call: vi.fn() };
    const transact = vi.fn(async () => ({ status: 'suspended' as const, reason: 'wait' as const }));
    const mockStore: SessionStore = {
      snapshot: async () => {
        throw new Error('unused');
      },
      transact: transact as SessionStore['transact'],
    };
    const humanHandler = withHumanInteraction(mockStore, () => 100)(nextMock);
    const humanOp = {
      id: 'e-human',
      turnId: 't1',
      input: {
        type: 'CALL' as const,
        interaction: 'human' as const,
        target: {
          providerId: 'human',
          capabilityId: 'ask',
          contractId: 'archer.tool@1',
          revision: '1',
        },
        input: { reason: 'Confirm?' },
      },
      plannedFacts: [],
    };
    const humanCtx: HandlerContext = {
      agentId: 'a1',
      turnId: 't1',
      effectId: 'e-human',
      inferenceHistory: [],
      effectRequests: [],
      compactions: [],
      executeInference: async () => {
        throw new Error('unused');
      },
      commitCompaction: async () => {
        throw new Error('unused');
      },
      signal: new AbortController().signal,
      now: () => 100,
      get inference(): never {
        throw new Error('unused');
      },
      prepare: async () => null,
      target: {
        ref: humanOp.input.target,
        metadata: {
          description: 'Ask',
          inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
          execution: 'read',
          interaction: 'human',
        },
        invoke: vi.fn(),
      },
      targetError: null,
      isStopping: () => false,
    };

    await expect(humanHandler.call(humanOp, humanCtx)).rejects.toMatchObject({ reason: 'wait' });
    expect(transact).toHaveBeenCalledTimes(1);
    expect(nextMock.call).not.toHaveBeenCalled();

    // 独立测试 withDurability 历史复用（不需要 Camp 或真实 Provider）
    const journal = new MemoryAgentJournal();
    const modelTarget = {
      providerId: 'mock',
      capabilityId: 'model',
      contractId: 'archer.inference@1',
      revision: '1',
    };
    await journal.append({
      agentId: 'dur-unit',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              agentId: 'dur-unit',
              createKey: 'k1',
              capabilityFormat: 'provider',
              policyId: 'function-call',
              instructions: 'Test.',
              inference: modelTarget,
              createdAt: 100,
            },
          },
        },
        {
          scope: 'agent',
          event: {
            type: 'input.accepted',
            data: {
              requestId: 'r1',
              command: 'send',
              signature: 's1',
              inputId: 'i1',
              input: { text: 'hi' },
              allowShell: false,
              acceptedAt: 101,
            },
          },
        },
        { scope: 'agent', event: { type: 'input.consumed', data: { inputId: 'i1', turnId: 't1' } } },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'turn.created',
            data: { turnId: 't1', inputId: 'i1', allowShell: false, commandMode: 'ask', createdAt: 102 },
          },
        },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'effect.created',
            data: {
              effectId: 'e-done',
              idempotencyKey: 'idem-done',
              effect: { type: 'INFER', target: modelTarget, messages: [], promptPrefixCount: 0 },
              createdAt: 103,
            },
          },
        },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'effect.started',
            data: { effectId: 'e-done', effectType: 'INFER', attempt: 1, startedAt: 104 },
          },
        },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'inference.requested',
            data: {
              effectId: 'e-done',
              requestId: 'e-done:request:1',
              purpose: 'agent',
              request: { type: 'INFER', target: modelTarget, messages: [], promptPrefixCount: 0 },
              requestedAt: 105,
            },
          },
        },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'inference.responded',
            data: {
              effectId: 'e-done',
              requestId: 'e-done:request:1',
              result: { content: 'cached-answer' },
              respondedAt: 106,
            },
          },
        },
        {
          scope: 'turn',
          turnId: 't1',
          event: {
            type: 'effect.completed',
            data: {
              effectId: 'e-done',
              effectType: 'INFER',
              result: { content: 'cached-answer' },
              durationMs: 2,
              finishedAt: 107,
            },
          },
        },
      ],
    });
    const settledState = replayAgent('dur-unit', await journal.read('dur-unit'))!;
    const settledStore: SessionStore = {
      snapshot: async () => ({ state: settledState, admitted: true, stopping: false, fault: null }),
      transact: async () => {
        throw new Error('should not transact on reuse');
      },
    };
    const durHandler = withDurability(settledStore)(nextMock);
    const reused = await durHandler.infer({
      id: 'e-done',
      turnId: 't1',
      input: { type: 'INFER', target: modelTarget, messages: [], promptPrefixCount: 0 },
      plannedFacts: [],
    });
    expect(reused).toMatchObject({ status: 'completed', result: { content: 'cached-answer' } });
    expect(nextMock.infer).not.toHaveBeenCalled();
  });
});
