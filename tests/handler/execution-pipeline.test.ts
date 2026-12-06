/**
 * 线性 Effect 执行管线：授权、审计隔离、人工挂起识别与未支持类型拒绝。
 */

import { describe, expect, it } from 'vitest';
import { defaultContextProfile } from '@archer/contracts';
import type { Effect } from '@archer/contracts';
import {
  authorizeEffect,
  canSuspendHumanInteraction,
  createAuditDecorator,
  createEffectIOHandler,
  executeEffect,
  type EffectExecutionRecord,
  type HandlerContext,
} from '@archer/handler';

const inferEffect: Effect = {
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
  it('executeEffect 记录执行结果与耗时，并隔离审计回调异常', async () => {
    let time = 10;
    const records: EffectExecutionRecord[] = [];

    const outcome = await executeEffect(
      inferEffect,
      context(() => {
        time += 25;
        return time;
      }),
      createEffectIOHandler([createAuditDecorator((record) => records.push(record))]),
    );

    expect(outcome?.status).toBe('completed');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      agentId: 'agent-1',
      turnId: 'turn-1',
      effectId: 'effect-1',
      type: 'INFER',
      status: 'completed',
    });

    const isolated = await executeEffect(
      inferEffect,
      context(),
      createEffectIOHandler([
        createAuditDecorator(() => {
          throw new Error('telemetry sink crashed');
        }),
      ]),
    );
    expect(isolated?.status).toBe('completed');
  });

  it('非法人工交互声明不被挂起，由 authorizeEffect 确定拒绝', async () => {
    const invalidHuman: Effect = {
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
    const outcome = await executeEffect(invalidHuman, ctx);
    expect(outcome).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  });

  it('未授权 Shell 调用被 authorizeEffect 拦截', () => {
    const shellCall: Effect = {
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
    const unknownEffect = { type: 'UNKNOWN_EFFECT' } as unknown as Effect;
    const outcome = await executeEffect(unknownEffect, context());
    expect(outcome).toMatchObject({
      status: 'failed',
      error: { code: 'EFFECT_UNSUPPORTED' },
    });
  });
});
