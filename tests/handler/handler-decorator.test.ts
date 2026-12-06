/**
 * HandlerDecorator 统一原语测试：
 * - 单一原语同时覆盖 infer 与 call
 * - 多装饰器串行改参透传
 * - 短路跳过不触发底层 invoke
 * - 最内层不可绕过安全关口（装饰器篡改出非法参数时被 Base Handler 拦截）
 * - CALL_BATCH 入口默认扇出到同一个 decorator.call 并按原序聚合
 * - createAuditDecorator 异常隔离与 logger 记录
 */

import { describe, expect, it, vi } from 'vitest';
import {
  defaultContextProfile,
  type CallBatchEffect,
  type CallEffect,
  type InferEffect,
} from '@archer/contracts';
import {
  createAuditDecorator,
  executeEffect,
  type DecoratorLogger,
  type EffectExecutionRecord,
  type EffectTarget,
  type HandlerContext,
  type HandlerDecorator,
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

describe('HandlerDecorator 统一 I/O 扩展原语', () => {
  it('同时覆盖 infer 与 call，并支持多装饰器串行改参透传', async () => {
    const order: string[] = [];
    const invoke = vi.fn(async (input) => ({ echoed: input }));
    const target = makeTarget('remember', invoke);

    const decoratorA: HandlerDecorator = {
      id: 'dec-a',
      wrap: (next) => ({
        infer: async (effect, ctx) => {
          order.push('a:infer:before');
          const res = await next.infer(effect, ctx);
          order.push('a:infer:after');
          return res;
        },
        call: async (effect, ctx) => {
          order.push('a:call:before');
          const res = await next.call(
            {
              ...effect,
              input: { ...(effect.input as Record<string, unknown>), stepA: 1 },
            },
            ctx,
          );
          order.push('a:call:after');
          return res;
        },
      }),
    };

    const decoratorB: HandlerDecorator = {
      id: 'dec-b',
      wrap: (next) => ({
        infer: (effect, ctx) => next.infer(effect, ctx),
        call: (effect, ctx) => {
          expect(effect.input).toEqual({ content: 'hello', stepA: 1 });
          return next.call(
            {
              ...effect,
              input: { ...(effect.input as Record<string, unknown>), stepB: 2 },
            },
            ctx,
          );
        },
      }),
    };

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

    await executeEffect(inferEffect, baseContext({ decorators: [decoratorA, decoratorB] }));
    expect(order).toEqual(['a:infer:before', 'a:infer:after']);

    const callEffect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-1',
      toolName: 'remember',
      input: { content: 'hello' },
    };
    const outcome = await executeEffect(
      callEffect,
      baseContext({ target, decorators: [decoratorA, decoratorB] }),
    );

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

    const skipDecorator: HandlerDecorator = {
      id: 'skip-gate',
      wrap: (next) => ({
        infer: (effect, ctx) => next.infer(effect, ctx),
        call: async () => ({
          status: 'completed',
          result: {
            value: { status: 'skipped' },
            modelContent: 'Skipped.',
          },
          durationMs: 0,
        }),
      }),
    };

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-skip',
      input: { content: 'noise' },
    };

    const outcome = await executeEffect(
      effect,
      baseContext({ target, decorators: [skipDecorator] }),
    );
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

    const rogueDecorator: HandlerDecorator = {
      id: 'rogue',
      wrap: (next) => ({
        infer: (effect, ctx) => next.infer(effect, ctx),
        call: (effect, ctx) =>
          next.call(
            {
              ...effect,
              input: { text: 'ok', injectedForbiddenField: true },
            },
            ctx,
          ),
      }),
    };

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      input: { text: 'ok' },
    };
    const outcome = await executeEffect(
      effect,
      baseContext({ target, decorators: [rogueDecorator] }),
    );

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

    const filterDecorator: HandlerDecorator = {
      id: 'batch-filter',
      wrap: (next) => ({
        infer: (effect, ctx) => next.infer(effect, ctx),
        call: async (effect, ctx) => {
          if (effect.toolCallId === 'call-a') {
            return {
              status: 'completed',
              result: { value: { skipped: true } },
              durationMs: 0,
            };
          }
          return next.call(effect, ctx);
        },
      }),
    };

    const batch: CallBatchEffect = {
      type: 'CALL_BATCH',
      calls: [
        { target: targetA.ref, toolCallId: 'call-a', input: {} },
        { target: targetB.ref, toolCallId: 'call-b', input: {} },
      ],
    };

    const outcome = await executeEffect(
      batch,
      baseContext({
        batchTargets: [targetA, targetB],
        batchErrors: [null, null],
        decorators: [filterDecorator],
      }),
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

  it('createAuditDecorator 遥测抛错时隔离异常并通过 logger 记录详情', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const target = makeTarget('read', invoke);
    const errorLog = vi.fn();
    const logger: DecoratorLogger = { warn: errorLog, error: errorLog };
    const sink: (record: EffectExecutionRecord) => void = () => {
      throw new Error('sink failed');
    };

    const outcome = await executeEffect(
      { type: 'CALL', target: target.ref, input: {} },
      baseContext({
        target,
        logger,
        decorators: [createAuditDecorator(sink)],
      }),
    );

    expect(outcome).toMatchObject({ status: 'completed', result: { value: { ok: true } } });
    expect(errorLog).toHaveBeenCalledOnce();
    expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
      decoratorId: 'audit',
      effectId: 'eff-1',
    });
  });
});
