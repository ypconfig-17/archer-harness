/**
 * CallHook 单元测试：
 * - 多 Hook 串行改参（后者接收前者改写后的最新 input）
 * - before 返回 skip 时短路跳过底层 invoke 并正常返回 CallResult
 * - after 抛错不推翻主结果，且通过 logger 记录 hookName、callId 与异常详情
 * - CALL_BATCH 每个子项独立经过 CallHook
 */

import { describe, expect, it, vi } from 'vitest';
import type { CallBatchEffect, CallEffect } from '@archer/contracts';
import {
  executeEffect,
  type CallHook,
  type CallHookLogger,
  type EffectTarget,
  type HandlerContext,
} from '@archer/handler';

function baseContext(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    agentId: 'agent-hook',
    turnId: 'turn-1',
    effectId: 'eff-1',
    inferenceHistory: [],
    effectRequests: [],
    compactions: [],
    executeInference: async () => {
      throw new Error('Not used');
    },
    commitCompaction: async () => {
      throw new Error('Not used');
    },
    signal: new AbortController().signal,
    now: () => 100,
    inference: { infer: async () => ({ content: '' }) },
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
      inputSchema: { type: 'object' },
      execution: 'read',
    },
    invoke,
  };
}

describe('CallHook 生命周期钩子', () => {
  it('多 CallHook 串行执行 before 时透传最新 input，不覆盖丢失', async () => {
    const invoke = vi.fn(async (input) => ({ echoed: input }));
    const target = makeTarget('remember', invoke);

    const hookA: CallHook = {
      name: 'hook-a',
      before: ({ input }) => ({
        action: 'allow',
        input: { ...(input as Record<string, unknown>), stepA: 1 },
      }),
    };
    const hookB: CallHook = {
      name: 'hook-b',
      before: ({ input }) => {
        expect(input).toEqual({ content: 'hello', stepA: 1 });
        return {
          action: 'allow',
          input: { ...(input as Record<string, unknown>), stepB: 2 },
        };
      },
    };

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-1',
      toolName: 'remember',
      input: { content: 'hello' },
    };

    const outcome = await executeEffect(
      effect,
      baseContext({ target, callHooks: [hookA, hookB] }),
    );

    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toEqual({ content: 'hello', stepA: 1, stepB: 2 });
    expect(outcome).toMatchObject({
      status: 'completed',
      result: { value: { echoed: { content: 'hello', stepA: 1, stepB: 2 } } },
    });
  });

  it('before 返回 skip 时短路跳过底层 invoke，并触发 after 观测', async () => {
    const invoke = vi.fn(async () => ({ saved: true }));
    const afterSpy = vi.fn();
    const target = makeTarget('remember', invoke);

    const gateHook: CallHook = {
      name: 'memory-write-gate',
      before: () => ({
        action: 'skip',
        result: {
          value: { status: 'skipped', reason: 'low-value' },
          modelContent: 'Skipped memory write.',
        },
      }),
      after: afterSpy,
    };

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-skip',
      toolName: 'remember',
      input: { content: 'noise' },
    };

    const outcome = await executeEffect(
      effect,
      baseContext({ target, callHooks: [gateHook] }),
    );

    expect(invoke).not.toHaveBeenCalled();
    expect(afterSpy).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      status: 'completed',
      result: {
        value: { status: 'skipped', reason: 'low-value' },
        modelContent: 'Skipped memory write.',
      },
    });
  });

  it('after 抛出异常不推翻主结果，且通过 logger 记录 hook.name、callId 与异常详情', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const target = makeTarget('read', invoke);
    const errorLog = vi.fn();
    const logger: CallHookLogger = {
      warn: errorLog,
      error: errorLog,
    };

    const failingHook: CallHook = {
      name: 'telemetry-feedback',
      after: () => {
        throw new Error('feedback backend down');
      },
    };

    const effect: CallEffect = {
      type: 'CALL',
      target: target.ref,
      toolCallId: 'call-after-err',
      toolName: 'read',
      input: {},
    };

    const outcome = await executeEffect(
      effect,
      baseContext({ target, callHooks: [failingHook], logger }),
    );

    expect(outcome).toMatchObject({
      status: 'completed',
      result: { value: { ok: true } },
    });
    expect(errorLog).toHaveBeenCalledOnce();
    const [, details] = errorLog.mock.calls[0]!;
    expect(details).toMatchObject({
      hookName: 'telemetry-feedback',
      callId: 'call-after-err',
    });
  });

  it('CALL_BATCH 中每个子项独立经过 CallHook，单项 skip 不影响其他项并发执行', async () => {
    const invokeA = vi.fn(async () => ({ from: 'a' }));
    const invokeB = vi.fn(async () => ({ from: 'b' }));
    const targetA = makeTarget('cap-a', invokeA);
    const targetB = makeTarget('cap-b', invokeB);

    const hook: CallHook = {
      name: 'batch-filter',
      before: ({ callId }) => {
        if (callId === 'call-a') {
          return { action: 'skip', result: { value: { skipped: true } } };
        }
      },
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
        callHooks: [hook],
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
});
