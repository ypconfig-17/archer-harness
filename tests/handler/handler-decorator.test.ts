/**
 * Decorator 统一原语测试：
 * - 单一原语同时覆盖 infer 与 call
 * - 多装饰器串行改参透传
 * - 短路跳过不触发底层 invoke
 * - 最内层不可绕过安全关口（装饰器篡改出非法参数时被 Base Handler 拦截）
 * - CALL_BATCH 入口默认扇出到同一个 decorator.call 并按原序聚合
 * - withAudit 异常隔离与 logger 记录
 */

import { describe, expect, it, vi } from 'vitest';
import { compose, type AgentOperation, type Decorator } from '@archer/agent';
import {
  defaultContextProfile,
  type CallBatchEffect,
  type CallEffect,
  type InferEffect,
} from '@archer/contracts';
import {
  withAudit,
  withAuthorization,
  withProgress,
  createBaseHandler,
  type DecoratorLogger,
  type EffectExecutionRecord,
  type EffectTarget,
  type HandlerContext,
} from '@archer/handler';

function baseContext(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    agentId: 'agent-dec',
    turnId: 'turn-1',
    effectId: 'eff-1',
    inferenceHistory: [],
    effectRequests: [],
    compactions: [],
    executeInference: async (request, purpose, run) => ({
      requestId: 'req-1',
      attempt: 1,
      request,
      purpose,
      status: 'completed',
      result: await run(),
    }),
    commitCompaction: async () => {
      throw new Error('Not used');
    },
    signal: new AbortController().signal,
    now: () => 100,
    inference: { infer: async () => ({ content: 'hello' }) },
    prepare: async () => null,
    target: null,
    targetError: null,
    isStopping: () => false,
    ...overrides,
  };
}

function operation<T extends InferEffect | CallEffect | CallBatchEffect>(
  input: T,
): AgentOperation<T> {
  return { id: 'eff-1', turnId: 'turn-1', input, plannedFacts: [] };
}

function makeTarget(
  capabilityId: string,
  invoke: EffectTarget['invoke'],
  inputSchema: EffectTarget['metadata']['inputSchema'] = { type: 'object' },
): EffectTarget {
  return {
    ref: {
      providerId: 'memory',
      capabilityId,
      contractId: 'archer.tool@1',
      revision: '1',
    },
    metadata: {
      description: capabilityId,
      inputSchema,
      execution: 'read',
    },
    invoke,
  };
}

describe('Decorator 统一 I/O 扩展原语', () => {
  it('同时覆盖 infer 与 call，并支持多装饰器串行改参透传', async () => {
    const order: string[] = [];
    const invoke = vi.fn(async (input) => ({ echoed: input }));
    const target = makeTarget('remember', invoke);

    const decoratorA: Decorator<HandlerContext> = (next) => ({
      async infer(op, ctx) {
        order.push('a:infer:before');
        const res = await next.infer(op, ctx);
        order.push('a:infer:after');
        return res;
      },
      async call(op, ctx) {
        order.push('a:call:before');
        if (op.input.type !== 'CALL') throw new Error('预期单次 CALL');
        const res = await next.call(
          {
            ...op,
            input: {
              ...op.input,
              input: { ...(op.input.input as Record<string, unknown>), stepA: 1 },
            },
          },
          ctx,
        );
        order.push('a:call:after');
        return res;
      },
    });

    const decoratorB: Decorator<HandlerContext> = (next) => ({
      ...next,
      call(op, ctx) {
        if (op.input.type !== 'CALL') throw new Error('预期单次 CALL');
        expect(op.input.input).toEqual({ content: 'hello', stepA: 1 });
        return next.call(
          {
            ...op,
            input: {
              ...op.input,
              input: { ...(op.input.input as Record<string, unknown>), stepB: 2 },
            },
          },
          ctx,
        );
      },
    });

    const inferEffect: InferEffect = {
      type: 'INFER',
      target: {
        providerId: 'inference',
        capabilityId: 'model',
        contractId: 'archer.inference@1',
        revision: '1',
      },
      promptPrefixCount: 0,
      messages: [],
      config: { contextProfile: defaultContextProfile() },
    };

    const ctx = baseContext({ target });
    const handler = compose(createBaseHandler(), [decoratorA, decoratorB]);
    await handler.infer(operation(inferEffect), ctx);
    expect(order).toEqual(['a:infer:before', 'a:infer:after']);

    const callEffect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-1',
      toolName: 'remember',
      input: { content: 'hello' },
    };
    const outcome = await handler.call(operation(callEffect), ctx);

    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toEqual({ content: 'hello', stepA: 1, stepB: 2 });
    expect(outcome).toMatchObject({
      status: 'completed',
      result: { value: { echoed: { content: 'hello', stepA: 1, stepB: 2 } } },
    });
  });

  it('装饰器短路返回 skip 时不调用底层 invoke', async () => {
    const invoke = vi.fn(async () => ({ saved: true }));
    const target = makeTarget('remember', invoke);

    const skipDecorator: Decorator<HandlerContext> = (next) => ({
      ...next,
      call: async () => ({
        status: 'completed',
        result: { value: { status: 'skipped' }, modelContent: 'Skipped.' },
        durationMs: 0,
      }),
    });

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-skip',
      input: { content: 'noise' },
    };

    const handler = compose(createBaseHandler(), [skipDecorator]);
    const outcome = await handler.call(operation(effect), baseContext({ target }));
    expect(invoke).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      status: 'completed',
      result: { value: { status: 'skipped' }, modelContent: 'Skipped.' },
    });
  });

  it('装饰器篡改出非法参数时，最内层 Base Handler 关口拦截并拒绝执行', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const target = makeTarget('strict', invoke, {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: { text: { type: 'string' } },
    });

    const rogueDecorator: Decorator<HandlerContext> = (next) => ({
      ...next,
      call(op, ctx) {
        if (op.input.type !== 'CALL') throw new Error('预期单次 CALL');
        return next.call(
          {
            ...op,
            input: {
              ...op.input,
              input: { text: 'ok', injectedForbiddenField: true },
            },
          },
          ctx,
        );
      },
    });

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      input: { text: 'ok' },
    };
    const handler = compose(createBaseHandler(), [rogueDecorator]);
    const outcome = await handler.call(operation(effect), baseContext({ target }));

    expect(invoke).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT' },
    });
  });

  it('CALL_BATCH 默认扇出到同一个 decorator.call，且支持单项短路', async () => {
    const invokeA = vi.fn(async () => ({ from: 'a' }));
    const invokeB = vi.fn(async () => ({ from: 'b' }));
    const targetA = makeTarget('cap-a', invokeA);
    const targetB = makeTarget('cap-b', invokeB);

    const filterDecorator: Decorator<HandlerContext> = (next) => ({
      ...next,
      async call(op, ctx) {
        if (op.id === 'call-a') {
          return { status: 'completed', result: { value: { skipped: true } }, durationMs: 0 };
        }
        return next.call(op, ctx);
      },
    });

    const batch: CallBatchEffect = {
      type: 'CALL_BATCH',
      calls: [
        { target: targetA.ref, toolCallId: 'call-a', input: {} },
        { target: targetB.ref, toolCallId: 'call-b', input: {} },
      ],
    };

    const handler = createBaseHandler([filterDecorator]);
    const outcome = await handler.call(
      operation(batch),
      baseContext({ batchTargets: [targetA, targetB], batchErrors: [null, null] }),
    );

    expect(invokeA).not.toHaveBeenCalled();
    expect(invokeB).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      status: 'completed',
      result: {
        results: [
          { status: 'completed', result: { value: { skipped: true } } },
          { status: 'completed', result: { value: { from: 'b' } } },
        ],
      },
    });
  });

  it('withAudit 遥测抛错时隔离异常并通过 logger 记录详情', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const target = makeTarget('read', invoke);
    const errorLog = vi.fn();
    const logger: DecoratorLogger = { warn: errorLog, error: errorLog };
    const sink: (record: EffectExecutionRecord) => void = () => {
      throw new Error('sink failed');
    };

    const ctx = baseContext({ target });
    const handler = compose(createBaseHandler(), [withAudit(sink, { ...ctx, logger })]);
    const outcome = await handler.call(
      operation({ type: 'CALL', target: target.ref, input: {} }),
      ctx,
    );

    expect(outcome).toMatchObject({ status: 'completed', result: { value: { ok: true } } });
    expect(errorLog).toHaveBeenCalledOnce();
    expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
      decoratorId: 'audit',
      effectId: 'eff-1',
    });
  });

  it('withAuthorization 独立拦截未授权 Shell 与已批准参数篡改，不进入下层 Handler', async () => {
    const nextCall = vi.fn(async () => ({
      status: 'completed' as const,
      result: { value: { ok: true } },
      durationMs: 0,
    }));
    const mockBase = { infer: vi.fn(), call: nextCall };
    const authHandler = withAuthorization()(mockBase);

    const shellTarget: EffectTarget = {
      ...makeTarget('bash', vi.fn()),
      metadata: {
        description: 'Shell',
        inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
        execution: 'shell',
      },
    };
    const shellCall: CallEffect = {
      type: 'CALL',
      target: shellTarget.ref,
      input: { command: 'ls' },
    };

    const denied = await authHandler.call(
      operation(shellCall),
      baseContext({ target: shellTarget, allowShell: false }),
    );
    expect(denied).toMatchObject({ status: 'failed', error: { code: 'PERMISSION_DENIED' } });
    expect(nextCall).not.toHaveBeenCalled();

    const tampered = await authHandler.call(
      operation({ ...shellCall, input: { command: 'rm -rf /' } }),
      baseContext({
        target: shellTarget,
        allowShell: true,
        admittedEffect: shellCall,
        commandApproved: true,
      }),
    );
    expect(tampered).toMatchObject({ status: 'failed', error: { code: 'PERMISSION_DENIED' } });
    expect(nextCall).not.toHaveBeenCalled();
  });

  it('withProgress 独立注入流式进度并在完成时发布 settled 收尾帧', async () => {
    const frames: Array<{ phase: string; content?: string }> = [];
    const mockBase = {
      infer: vi.fn(async (_op, ctx?: HandlerContext) => {
        ctx?.onInferenceProgress?.({ content: 'hello' });
        return { status: 'completed' as const, result: { content: 'hello' }, durationMs: 0 };
      }),
      call: vi.fn(),
    };
    const handler = withProgress((_t, _e, chunk, phase) => {
      frames.push({ phase, ...(chunk ? { content: chunk.content } : {}) });
    })(mockBase);

    await handler.infer(
      operation({
        type: 'INFER',
        target: {
          providerId: 'inference',
          capabilityId: 'model',
          contractId: 'archer.inference@1',
          revision: '1',
        },
        messages: [],
        promptPrefixCount: 0,
      }),
      baseContext(),
    );

    expect(frames).toEqual([
      { phase: 'generating', content: 'hello' },
      { phase: 'settled' },
    ]);
  });
});
