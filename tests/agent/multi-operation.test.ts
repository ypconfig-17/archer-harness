/**
 * 第一阶段多普通 CALL 计算模型测试：
 * - 一次决策产生 0 / 1 / N 个普通 CALL（不再生成 CALL_BATCH）
 * - 同批未全部收束时返回 0 新操作且暂不投影；全部收束后按原 toolCallId 顺序幂等投影
 * - Mock / Base / Replay / Durable 四种运行环境共享相同 runAgent() 语义
 * - 多操作下的崩溃恢复（A completed + B started/unknown + C created）、取消与历史 CALL_BATCH 兼容
 */

import { describe, expect, it, vi } from 'vitest';
import {
  abortDecision,
  applySessionPolicy,
  buildAgentComputation,
  compose,
  DraftBuilder,
  ExecutionSuspended,
  foldAgentDraft,
  recoverDecision,
  runAgent,
  type Handler,
  type SessionState,
} from '@archer/agent';
import { defaultContextProfile, type CallEffect, type Camp, type InferEffect, type Tool } from '@archer/contracts';
import {
  createBaseHandler,
  createReplayHandler,
  ExecutionCommitError,
  withAdmission,
  withAuthorization,
  withDurability,
  withModelAccounting,
  withResource,
  type SessionStore,
} from '@archer/handler';

const MODEL_REF = {
  providerId: 'mock',
  capabilityId: 'model',
  contractId: 'archer.inference@1',
  revision: '1',
} as const;

const READ_REF = {
  providerId: 'fs',
  capabilityId: 'read',
  contractId: 'archer.tool@1',
  revision: '1',
} as const;

function makeInitialState(): SessionState {
  let state = foldAgentDraft(null, {
    scope: 'agent',
    event: {
      type: 'agent.created',
      data: {
        agentId: 'agent-multi',
        createKey: 'k-multi',
        capabilityFormat: 'provider',
        policyId: 'function-call',
        instructions: 'Test multi-op.',
        inference: { contextProfile: defaultContextProfile() },
        workspace: { cwd: '/tmp', readRoots: ['/tmp'], editRoots: ['/tmp'] },
        createdAt: 100,
      },
    },
  });
  const builder = new DraftBuilder(state);
  builder.agent({
    type: 'input.accepted',
    data: {
      requestId: 'req-1',
      command: 'send',
      signature: 'sig-1',
      inputId: 'in-1',
      input: { text: 'read three files' },
      allowShell: false,
      commandMode: 'ask',
      acceptedAt: 101,
    },
  });
  builder.agent({ type: 'input.consumed', data: { inputId: 'in-1', turnId: 't-1' } });
  builder.turn('t-1', {
    type: 'turn.created',
    data: { turnId: 't-1', inputId: 'in-1', allowShell: false, commandMode: 'ask', createdAt: 102 },
  });
  state = builder.finish().state;
  return state;
}

function promptFrame() {
  return {
    prefix: [],
    tools: [
      {
        name: 'fs_read',
        target: READ_REF,
        description: 'Read file',
        parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
        readOnly: true,
      },
    ],
    preparations: [],
    inference: MODEL_REF,
  };
}

function createMemoryStore(initialState: SessionState, now = 200): {
  store: SessionStore;
  getState: () => SessionState;
} {
  let state = initialState;
  let seq = initialState.seq;
  const store: SessionStore = {
    snapshot: async () => ({ state, admitted: true, stopping: false, fault: null }),
    transact: async (run) => {
      const outcome = run(state, {
        now,
        decisionContext: { now, id: (prefix) => `${prefix}-${++seq}` },
      });
      if (outcome.kind === 'commit') {
        for (const draft of outcome.decision.drafts) {
          seq += 1;
          state = foldAgentDraft(state, draft, seq);
        }
      }
      return outcome.result;
    },
  };
  return { store, getState: () => state };
}

describe('第一阶段：0/1/N 普通 CALL 计算模型', () => {
  it('一次推理产生 N 个普通 CALL，部分结算产生 0 个新操作，全部收束后按 toolCallId 顺序投影', async () => {
    const baseState = makeInitialState();
    const initial = buildAgentComputation(baseState, 't-1', { now: 110 }, promptFrame());
    expect(initial.pendingOperations).toHaveLength(1);
    expect(initial.pendingOperations[0]!.input.type).toBe('INFER');

    // 模拟 INFER 返回 3 个只读 toolCalls
    const inferOp = initial.pendingOperations[0]!;
    const afterInferBuilder = new DraftBuilder(initial.state);
    afterInferBuilder.turn('t-1', {
      type: 'effect.started',
      data: { effectId: inferOp.id, effectType: 'INFER', attempt: 1, startedAt: 111 },
    });
    const inferResult = {
      content: '',
      stopReason: 'toolUse' as const,
      toolCalls: [
        { id: 'tc-1', name: 'fs_read', input: { file: 'A.ts' } },
        { id: 'tc-2', name: 'fs_read', input: { file: 'B.ts' } },
        { id: 'tc-3', name: 'fs_read', input: { file: 'C.ts' } },
      ],
    };
    afterInferBuilder.turn('t-1', {
      type: 'inference.requested',
      data: {
        effectId: inferOp.id,
        requestId: `${inferOp.id}:request:1`,
        purpose: 'agent',
        request: inferOp.input as InferEffect,
        requestedAt: 112,
      },
    });
    afterInferBuilder.turn('t-1', {
      type: 'inference.responded',
      data: {
        effectId: inferOp.id,
        requestId: `${inferOp.id}:request:1`,
        result: inferResult,
        respondedAt: 113,
      },
    });
    afterInferBuilder.turn('t-1', {
      type: 'effect.completed',
      data: {
        effectId: inferOp.id,
        effectType: 'INFER',
        result: inferResult,
        durationMs: 2,
        finishedAt: 114,
      },
    });

    const stepCalls = buildAgentComputation(afterInferBuilder.finish().state, 't-1', { now: 115 });
    expect(stepCalls.pendingOperations).toHaveLength(3);
    expect(stepCalls.pendingOperations.map((op) => op.input.type)).toEqual(['CALL', 'CALL', 'CALL']);
    // 三个 Operation 共享同一份包含 3 个 effect.created 的 plannedFacts
    expect(
      stepCalls.pendingOperations[0]!.plannedFacts.filter(
        (d) => d.scope === 'turn' && d.event.type === 'effect.created',
      ),
    ).toHaveLength(3);

    // 即使 B、C、A 乱序开始与完成：中间只完成 C、A 时，不投影消息且产生 0 个新操作
    const midBuilder = new DraftBuilder(stepCalls.state);
    const [opA, opB, opC] = stepCalls.pendingOperations;
    for (const [op, content] of [
      [opC!, 'C-body'],
      [opA!, 'A-body'],
    ] as const) {
      midBuilder.turn('t-1', {
        type: 'effect.started',
        data: { effectId: op.id, effectType: 'CALL', attempt: 1, startedAt: 120 },
      });
      midBuilder.turn('t-1', {
        type: 'effect.completed',
        data: {
          effectId: op.id,
          effectType: 'CALL',
          result: { value: { content } },
          durationMs: 1,
          finishedAt: 121,
        },
      });
    }
    applySessionPolicy(
      midBuilder,
      {
        kind: 'effect.settled',
        turnId: 't-1',
        effectId: opA!.id,
        outcome: { status: 'completed', result: { value: { content: 'A-body' } }, durationMs: 1 },
      },
      { now: 122 },
    );
    const midState = midBuilder.finish().state;
    // B 仍处于 created：此时不会投影 A/C，也不会触发下一次 INFER
    expect(midState.messages.filter((m) => m.role === 'tool')).toHaveLength(0);

    // 最后一个 B 完成后：按原始 toolCallId 顺序 (tc-1 -> tc-2 -> tc-3) 投影并生成下一个 INFER
    const finalBuilder = new DraftBuilder(midState);
    finalBuilder.turn('t-1', {
      type: 'effect.started',
      data: { effectId: opB!.id, effectType: 'CALL', attempt: 1, startedAt: 123 },
    });
    finalBuilder.turn('t-1', {
      type: 'effect.completed',
      data: {
        effectId: opB!.id,
        effectType: 'CALL',
        result: { value: { content: 'B-body' } },
        durationMs: 1,
        finishedAt: 124,
      },
    });
    const nextStep = buildAgentComputation(finalBuilder.finish().state, 't-1', { now: 125 });
    expect(nextStep.pendingOperations).toHaveLength(1);
    expect(nextStep.pendingOperations[0]!.input.type).toBe('INFER');
    const toolMsgs = nextStep.state.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => [m.toolCallId, m.content])).toEqual([
      ['tc-1', '{"content":"A-body"}'],
      ['tc-2', '{"content":"B-body"}'],
      ['tc-3', '{"content":"C-body"}'],
    ]);
  });

  it('Mock / Base / Durable / Replay 四种 Handler 在多普通 CALL 下产生完全一致的 TurnResult', async () => {
    const readTool: Tool = {
      invoke: async (input) => ({ file: (input as { file: string }).file }),
    };
    const inferMock = async (effect: InferEffect) => {
      if (effect.messages.some((m) => m.role === 'tool')) {
        return { content: 'done: A, B', stopReason: 'stop' as const };
      }
      return {
        content: '',
        stopReason: 'toolUse' as const,
        toolCalls: [
          { id: 'c1', name: 'fs_read', input: { file: 'A' } },
          { id: 'c2', name: 'fs_read', input: { file: 'B' } },
        ],
      };
    };

    // 1. Mock Handler
    const mockHandler: Handler = {
      infer: async (op) => ({ status: 'completed', result: await inferMock(op.input), durationMs: 1 }),
      call: async (op) => ({
        status: 'completed',
        result: { value: await readTool.invoke((op.input as CallEffect).input, {} as never) },
        durationMs: 1,
      }),
    };
    const mockInitial = buildAgentComputation(makeInitialState(), 't-1', { now: 200 }, promptFrame());
    const mockResult = await runAgent(mockInitial, mockHandler);

    // 2. Durable Handler（withDurability + withResource + withAdmission + withAuthorization + createBaseHandler）
    const { store, getState } = createMemoryStore(makeInitialState(), 200);
    const camp: Camp = {
      has: () => true,
      list: () => [],
      resolve: ((ref: { providerId: string; capabilityId: string }) => {
        if (ref.providerId === 'mock') {
          return {
            ref,
            metadata: { description: 'model' },
            implementation: { infer: inferMock },
          };
        }
        return {
          ref,
          metadata: {
            description: 'read',
            inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
            execution: 'read',
          },
          implementation: readTool,
        };
      }) as Camp['resolve'],
      acquire: () => () => {},
      refreshProvider: async () => {},
      close: async () => {},
    };
    const durableHandler = compose(createBaseHandler(), [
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
      withAuthorization(),
    ]);

    const durableInitial = buildAgentComputation(getState(), 't-1', { now: 200 }, promptFrame());
    const durableResult = await runAgent(durableInitial, durableHandler, {
      readAuthoritativeState: async () => (await store.snapshot()).state,
      maxConcurrency: 1,
    });

    // 3. Replay Handler（基于 Durable 产出的权威日志重演）
    const replayStateBuilder = new DraftBuilder(getState());
    for (const d of durableResult.drafts) replayStateBuilder.add(d);
    const replayStart = makeInitialState();
    const replayHandler = createReplayHandler(replayStateBuilder.finish().state);
    const replayInitial = buildAgentComputation(replayStart, 't-1', { now: 200 }, promptFrame());
    const replayResult = await runAgent(replayInitial, replayHandler);

    // 4. Base Handler（通过 Base 调用真实工具）
    const baseHandler: Handler = {
      infer: mockHandler.infer,
      call: (op) =>
        createBaseHandler().call(op, {
          agentId: 'agent-multi',
          turnId: 't-1',
          effectId: op.id,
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
          now: () => 200,
          inference: undefined as never,
          prepare: async () => null,
          target: {
            ref: READ_REF,
            metadata: {
              description: 'read',
              inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
              execution: 'read',
            },
            invoke: readTool.invoke,
          },
          targetError: null,
          isStopping: () => false,
        }),
    };
    const baseInitial = buildAgentComputation(makeInitialState(), 't-1', { now: 200 }, promptFrame());
    const baseResult = await runAgent(baseInitial, baseHandler);

    expect(durableResult.error).toBeUndefined();
    expect(durableResult.status).toBe('completed');
    expect(mockResult.stopReason).toBe(durableResult.stopReason);
    expect(replayResult.stopReason).toBe(durableResult.stopReason);
    expect(baseResult.stopReason).toBe(durableResult.stopReason);
    expect(replayResult.drafts).toEqual(mockResult.drafts);
    expect(baseResult.drafts).toEqual(mockResult.drafts);
  });

  it('崩溃恢复与取消：A 已完成 + B started 转 unknown 不自动重试；abort 取消全部未开始兄弟 CALL', async () => {
    const initial = buildAgentComputation(makeInitialState(), 't-1', { now: 100 }, promptFrame());
    const b1 = new DraftBuilder(initial.state);
    const inferOp = initial.pendingOperations[0]!;
    b1.turn('t-1', {
      type: 'effect.started',
      data: { effectId: inferOp.id, effectType: 'INFER', attempt: 1, startedAt: 101 },
    });
    const inferRes = {
      content: '',
      stopReason: 'toolUse' as const,
      toolCalls: [
        { id: 'c1', name: 'fs_read', input: { file: 'A' } },
        { id: 'c2', name: 'fs_read', input: { file: 'B' } },
        { id: 'c3', name: 'fs_read', input: { file: 'C' } },
      ],
    };
    b1.turn('t-1', {
      type: 'inference.requested',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, purpose: 'agent', request: inferOp.input as InferEffect, requestedAt: 102 },
    });
    b1.turn('t-1', {
      type: 'inference.responded',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, result: inferRes, respondedAt: 103 },
    });
    b1.turn('t-1', {
      type: 'effect.completed',
      data: { effectId: inferOp.id, effectType: 'INFER', result: inferRes, durationMs: 1, finishedAt: 104 },
    });

    const multiStep = buildAgentComputation(b1.finish().state, 't-1', { now: 105 });
    const [opA, opB] = multiStep.pendingOperations;

    // 1. A completed, B started, C created -> 恢复时 B 转 unknown（不自动重试），runAgent 受控挂起 unknown
    const crashBuilder = new DraftBuilder(multiStep.state);
    crashBuilder.turn('t-1', {
      type: 'effect.started',
      data: { effectId: opA!.id, effectType: 'CALL', attempt: 1, startedAt: 106 },
    });
    crashBuilder.turn('t-1', {
      type: 'effect.completed',
      data: { effectId: opA!.id, effectType: 'CALL', result: { value: { ok: 'A' } }, durationMs: 1, finishedAt: 107 },
    });
    crashBuilder.turn('t-1', {
      type: 'effect.started',
      data: { effectId: opB!.id, effectType: 'CALL', attempt: 1, startedAt: 108 },
    });

    const recovered = recoverDecision(crashBuilder.finish().state, promptFrame(), { now: 200 });
    const recoveredTurn = recovered.state.turns.get('t-1')!;
    expect(recoveredTurn.status).toBe('waiting');
    expect(recoveredTurn.effects.find((e) => e.effectId === opB!.id)?.status).toBe('unknown');

    const compWaiting = buildAgentComputation(recovered.state, 't-1', { now: 201 });
    expect(compWaiting.waitingReason).toBe('unknown');
    expect(compWaiting.pendingOperations).toHaveLength(0);
    await expect(runAgent(compWaiting, { infer: vi.fn(), call: vi.fn() })).rejects.toMatchObject({
      reason: 'unknown',
    });

    // 2. A completed, B created, C created -> abortDecision 应取消 B 与 C 并终结 Turn
    const cancelBuilder = new DraftBuilder(multiStep.state);
    cancelBuilder.turn('t-1', {
      type: 'effect.started',
      data: { effectId: opA!.id, effectType: 'CALL', attempt: 1, startedAt: 106 },
    });
    cancelBuilder.turn('t-1', {
      type: 'effect.completed',
      data: { effectId: opA!.id, effectType: 'CALL', result: { value: { ok: 'A' } }, durationMs: 1, finishedAt: 107 },
    });
    const aborted = abortDecision(
      cancelBuilder.finish().state,
      { requestId: 'abort-1', turnId: 't-1', reason: 'user stop' },
      { now: 300 },
    );
    expect(aborted.ok).toBe(true);
    if (aborted.ok) {
      const turn = aborted.value.state.turns.get('t-1')!;
      expect(turn.status).toBe('cancelled');
      expect(turn.effects.filter((e) => e.status === 'cancelled')).toHaveLength(2);
    }
  });

  it('第二阶段执行屏障：READ(A,B,C) -> WRITE(D) -> READ(E,F) 并发与屏障隔离，且 Admission 阻止越过屏障', async () => {
    const writeRef = {
      providerId: 'fs',
      capabilityId: 'write',
      contractId: 'archer.tool@1',
      revision: '1',
    } as const;
    const events: string[] = [];
    let activeReads = 0;
    let maxConcurrentReads = 0;

    const readTool: Tool = {
      invoke: async (input) => {
        const file = (input as { file: string }).file;
        activeReads += 1;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        events.push(`start:read:${file}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`end:read:${file}`);
        activeReads -= 1;
        return { file };
      },
    };
    const writeTool: Tool = {
      invoke: async (input) => {
        const file = (input as { file: string }).file;
        events.push(`start:write:${file}`);
        await new Promise((r) => setTimeout(r, 5));
        events.push(`end:write:${file}`);
        return { written: file };
      },
    };

    const inferMock = async (effect: InferEffect) => {
      if (effect.messages.some((m) => m.role === 'tool')) {
        return { content: 'barrier-done', stopReason: 'stop' as const };
      }
      return {
        content: '',
        stopReason: 'toolUse' as const,
        toolCalls: [
          { id: 'c1', name: 'fs_read', input: { file: 'A' } },
          { id: 'c2', name: 'fs_read', input: { file: 'B' } },
          { id: 'c3', name: 'fs_read', input: { file: 'C' } },
          { id: 'c4', name: 'fs_write', input: { file: 'D' } },
          { id: 'c5', name: 'fs_read', input: { file: 'E' } },
          { id: 'c6', name: 'fs_read', input: { file: 'F' } },
        ],
      };
    };

    const { store, getState } = createMemoryStore(makeInitialState(), 200);
    const camp: Camp = {
      has: () => true,
      list: () => [],
      resolve: ((ref: { providerId: string; capabilityId: string }) => {
        if (ref.providerId === 'mock') {
          return { ref, metadata: { description: 'model' }, implementation: { infer: inferMock } };
        }
        if (ref.capabilityId === 'write') {
          return {
            ref,
            metadata: {
              description: 'write',
              inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
              execution: 'write',
            },
            implementation: writeTool,
          };
        }
        return {
          ref,
          metadata: {
            description: 'read',
            inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
            execution: 'read',
          },
          implementation: readTool,
        };
      }) as Camp['resolve'],
      acquire: () => () => {},
      refreshProvider: async () => {},
      close: async () => {},
    };

    const handler = compose(createBaseHandler(), [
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
      withAuthorization(),
    ]);

    const frame = {
      prefix: [],
      tools: [
        {
          name: 'fs_read',
          target: READ_REF,
          description: 'Read',
          parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
          readOnly: true,
        },
        {
          name: 'fs_write',
          target: writeRef,
          description: 'Write',
          parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
        },
      ],
      preparations: [],
      inference: MODEL_REF,
    };

    const initial = buildAgentComputation(getState(), 't-1', { now: 200 }, frame);
    const result = await runAgent(initial, handler, {
      readAuthoritativeState: async () => (await store.snapshot()).state,
      maxConcurrency: 4,
      isConcurrentRead: (op) =>
        op.input.type === 'CALL' && op.input.target.capabilityId === 'read',
    });

    expect(result.status).toBe('completed');
    expect(maxConcurrentReads).toBe(3);

    // 验证逻辑屏障：A/B/C 全部完成后才开始 D；D 完成后才开始 E/F
    const writeStartIdx = events.indexOf('start:write:D');
    const writeEndIdx = events.indexOf('end:write:D');
    expect(writeStartIdx).toBeGreaterThan(events.indexOf('end:read:A'));
    expect(writeStartIdx).toBeGreaterThan(events.indexOf('end:read:B'));
    expect(writeStartIdx).toBeGreaterThan(events.indexOf('end:read:C'));
    expect(events.indexOf('start:read:E')).toBeGreaterThan(writeEndIdx);
    expect(events.indexOf('start:read:F')).toBeGreaterThan(writeEndIdx);

    // 验证 withAdmission 最终准入防越障：在 A(created) 未完成时强行直接调用 D(WRITE) 必须被准入层拒绝
    const preAdmissionState = buildAgentComputation(makeInitialState(), 't-1', { now: 200 }, frame);
    const inferOp = preAdmissionState.pendingOperations[0]!;
    const b2 = new DraftBuilder(preAdmissionState.state);
    b2.turn('t-1', {
      type: 'effect.started',
      data: { effectId: inferOp.id, effectType: 'INFER', attempt: 1, startedAt: 201 },
    });
    const inferRes = {
      content: '',
      stopReason: 'toolUse' as const,
      toolCalls: [
        { id: 'c1', name: 'fs_read', input: { file: 'A' } },
        { id: 'c2', name: 'fs_write', input: { file: 'D' } },
      ],
    };
    b2.turn('t-1', {
      type: 'inference.requested',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, purpose: 'agent', request: inferOp.input as InferEffect, requestedAt: 202 },
    });
    b2.turn('t-1', {
      type: 'inference.responded',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, result: inferRes, respondedAt: 203 },
    });
    b2.turn('t-1', {
      type: 'effect.completed',
      data: { effectId: inferOp.id, effectType: 'INFER', result: inferRes, durationMs: 1, finishedAt: 204 },
    });
    const stepTwo = buildAgentComputation(b2.finish().state, 't-1', { now: 205 });
    const store2 = createMemoryStore(stepTwo.state, 206);
    const guardedHandler = compose(createBaseHandler(), [
      withDurability(store2.store),
      withResource(camp, {
        clock: () => 206,
        isStopping: () => false,
        registerInFlight: () => () => {},
        markBlocked: () => {},
        clearBlocked: () => {},
      }),
      withAdmission(store2.store),
    ]);
    await expect(guardedHandler.call(stepTwo.pendingOperations[1]!)).rejects.toMatchObject({
      reason: 'stop',
    });
  });

  it('runSliceWithLimit 并发切片同时出现 ExecutionCommitError 与 ExecutionSuspended 时不掩盖提交级故障', async () => {
    const baseState = makeInitialState();
    const initial = buildAgentComputation(baseState, 't-1', { now: 110 }, promptFrame());
    const inferOp = initial.pendingOperations[0]!;
    const b = new DraftBuilder(initial.state);
    b.turn('t-1', {
      type: 'effect.started',
      data: { effectId: inferOp.id, effectType: 'INFER', attempt: 1, startedAt: 111 },
    });
    const inferRes = {
      content: '',
      stopReason: 'toolUse' as const,
      toolCalls: [
        { id: 'c1', name: 'fs_read', input: { file: 'A' } },
        { id: 'c2', name: 'fs_read', input: { file: 'B' } },
      ],
    };
    b.turn('t-1', {
      type: 'inference.requested',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, purpose: 'agent', request: inferOp.input as InferEffect, requestedAt: 112 },
    });
    b.turn('t-1', {
      type: 'inference.responded',
      data: { effectId: inferOp.id, requestId: `${inferOp.id}:request:1`, result: inferRes, respondedAt: 113 },
    });
    b.turn('t-1', {
      type: 'effect.completed',
      data: { effectId: inferOp.id, effectType: 'INFER', result: inferRes, durationMs: 1, finishedAt: 114 },
    });
    const step = buildAgentComputation(b.finish().state, 't-1', { now: 115 });

    const racingHandler: Handler = {
      infer: vi.fn(),
      call: async (op) => {
        if ((op.input as CallEffect).toolCallId === 'c1') {
          throw new ExecutionSuspended('stop');
        }
        await new Promise((r) => setTimeout(r, 10));
        throw new ExecutionCommitError(new Error('journal unknown'));
      },
    };

    await expect(
      runAgent(step, racingHandler, {
        maxConcurrency: 2,
        isConcurrentRead: () => true,
      }),
    ).rejects.toBeInstanceOf(ExecutionCommitError);
  });
});
