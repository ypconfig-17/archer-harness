/**
 * 线性 Effect 执行管线：授权、审计隔离、人工挂起识别与未支持类型拒绝。
 */

import { describe, expect, it } from 'vitest';
import { compose } from '@archer/agent';
import { defaultContextProfile } from '@archer/contracts';
import type { CallEffect, InferEffect } from '@archer/contracts';
import {
  authorizeEffect,
  canSuspendHumanInteraction,
  createBaseHandler,
  withAudit,
  type EffectExecutionRecord,
  type HandlerContext,
} from '@archer/handler';

const inferEffect: InferEffect = {
  promptPrefixCount: 0,
  type: 'INFER',
  target: {
    providerId: 'inference',
    capabilityId: 'model',
    contractId: 'archer.inference@1',
    revision: 'test',
  },
  messages: [],
  config: { contextProfile: defaultContextProfile() },
};

function context(now: () => number = () => 0): HandlerContext {
  return {
    inferenceHistory: [],
    effectRequests: [],
    compactions: [],
    executeInference: async (request, purpose, run) => ({
      requestId: 'request-1',
      attempt: 1,
      request,
      purpose,
      status: 'completed',
      result: await run(),
    }),
    commitCompaction: async () => {
      throw new Error('Unexpected compaction.');
    },
    agentId: 'agent-1',
    turnId: 'turn-1',
    effectId: 'effect-1',
    signal: new AbortController().signal,
    now,
    inference: { infer: async () => ({ content: '' }) },
    prepare: async () => null,
    target: null,
    targetError: null,
    isStopping: () => false,
  };
}

describe('线性 Effect 执行管线', () => {
  it('审计记录执行结果和耗时，并隔离回调异常', async () => {
    let time = 10;
    const records: EffectExecutionRecord[] = [];
    const ctx = context(() => {
      time += 25;
      return time;
    });
    const op = { id: ctx.effectId, turnId: ctx.turnId, input: inferEffect, plannedFacts: [] };
    const base = createBaseHandler();
    const handler = compose(base, [withAudit((record) => records.push(record), ctx)]);
    expect((await handler.infer(op, ctx)).status).toBe('completed');
    expect(records).toEqual([
      expect.objectContaining({
        agentId: 'agent-1',
        turnId: 'turn-1',
        effectId: 'effect-1',
        type: 'INFER',
        status: 'completed',
        durationMs: expect.any(Number),
      }),
    ]);

    const isolated = compose(base, [
      withAudit(() => {
        throw new Error('telemetry sink crashed');
      }, ctx),
    ]);
    expect((await isolated.infer(op, ctx)).status).toBe('completed');
  });

  it('非法人工交互声明不被挂起，由 authorizeEffect 确定拒绝', async () => {
    const invalidHuman: CallEffect = {
      type: 'CALL',
      target: {
        providerId: 'human',
        capabilityId: 'ask',
        contractId: 'archer.tool@1',
        revision: '1',
      },
      interaction: 'human',
      input: { question: 'Approve?' },
    };
    const ctx: HandlerContext = {
      ...context(),
      target: {
        ref: invalidHuman.target,
        metadata: {
          description: 'Ask',
          inputSchema: {
            type: 'object',
            properties: { reason: { type: 'string' } },
            required: ['reason'],
          },
          execution: 'read',
          interaction: 'human',
        },
        invoke: async () => ({}),
      },
    };

    expect(canSuspendHumanInteraction(invalidHuman, ctx)).toBe(false);
    const outcome = await createBaseHandler().call(
      {
        id: ctx.effectId,
        turnId: ctx.turnId,
        input: invalidHuman,
        plannedFacts: [],
      },
      ctx,
    );
    expect(outcome).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  });

  it('未授权 Shell 调用被 authorizeEffect 拦截', () => {
    const shellCall: CallEffect = {
      type: 'CALL',
      target: {
        providerId: 'shell',
        capabilityId: 'exec',
        contractId: 'archer.tool@1',
        revision: '1',
      },
      input: { command: 'ls' },
    };
    const ctx: HandlerContext = {
      ...context(),
      allowShell: false,
      target: {
        ref: shellCall.target,
        metadata: {
          description: 'Shell',
          inputSchema: { type: 'object' },
          execution: 'shell',
        },
        invoke: async () => ({ output: 'ok' }),
      },
    };

    expect(authorizeEffect(shellCall, ctx)).toMatchObject({
      status: 'failed',
      error: { code: 'PERMISSION_DENIED' },
    });
  });

  it('未知 Effect 类型返回 EFFECT_UNSUPPORTED', async () => {
    const unknownEffect = { type: 'UNKNOWN_EFFECT' } as unknown as CallEffect;
    const ctx = context();
    const outcome = await createBaseHandler().call(
      { id: ctx.effectId, turnId: ctx.turnId, input: unknownEffect, plannedFacts: [] },
      ctx,
    );
    expect(outcome).toMatchObject({
      status: 'failed',
      error: { code: 'EFFECT_UNSUPPORTED' },
    });
  });
});
