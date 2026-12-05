/**
 * Handler 层 context.compact 认知门控与 2 步 best-effort 结算测试。
 */
import { expect, it, vi } from 'vitest';
import type { ContextProfile, InferEffect, Inference, Message } from '@archer/contracts';
import {
  type CognitionGatePort,
  type HandlerContext,
} from '@archer/handler';
import { manageContext } from '../../packages/handler/src/context-management.js';
import { handoffFor } from '../helpers/handoff';

function createProfile(): ContextProfile {
  return {
    id: 'test-profile',
    name: 'Test Profile',
    revision: 1,
    targetWindowTokens: 1000,
    steps: [
      {
        id: 'compact-step',
        kind: 'compact',
        enabled: true,
        when: {
          mode: 'any',
          rules: [{ metric: 'estimatedInputTokens', op: 'gte', value: 200 }],
        },
        params: {
          reserveTokens: 100,
          growthTokens: 100,
          keepRecentTokens: 100,
          summaryBudgetTokens: 256,
        },
      },
    ],
  };
}

function createHandlerContext(
  agentId: string,
  cognition: CognitionGatePort,
  inference: Inference,
): HandlerContext {
  return {
    agentId,
    turnId: 'turn-1',
    effectId: 'eff-1',
    inferenceHistory: [],
    effectRequests: [],
    compactions: [],
    executeInference: async (request, purpose, run) => ({
      requestId: 'req-1',
      purpose,
      status: 'completed',
      request,
      result: await run(),
      createdAt: 1,
      completedAt: 2,
    }),
    commitCompaction: async (requestId, coveredMessageCount) => ({
      requestId,
      coveredMessageCount,
      compactedAt: 2,
    }),
    signal: new AbortController().signal,
    now: () => 1,
    inference,
    prepare: async () => null,
    target: null,
    targetError: null,
    isStopping: () => false,
    cognition,
  };
}

function makeHistory(count: number, includeReadPath?: string): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < count; i++) {
    messages.push({ role: 'user', content: `Task step ${i}` });
    messages.push({
      role: 'assistant',
      content: `Working on step ${i} ` + 'x'.repeat(80),
      toolCalls: [
        {
          id: `call-${i}`,
          name: 'read_file',
          input: { path: i === 0 && includeReadPath ? includeReadPath : `/tmp/file-${i}.ts` },
        },
      ],
    });
    messages.push({
      role: 'tool',
      toolCallId: `call-${i}`,
      toolName: 'read_file',
      content: 'file content '.repeat(10),
    });
  }
  return messages;
}

const estimator: Inference = {
  measure: (effect) => ({
    contextWindow: 10_000,
    maxOutputTokens: 1_000,
    estimatedInputTokens: Math.ceil(JSON.stringify(effect.messages).length / 4),
    method: 'test-estimator',
  }),
  infer: async (effect) => ({
    content: handoffFor(effect),
    usage: { promptTokens: 50, completionTokens: 20 },
  }),
};

it('软阈值区间内若认知门控拒绝压缩，manageContext 跳过摘要', async () => {
  const decide = vi.fn(async () => ({
    allow: false,
    score: 0.1,
    source: 'neural' as const,
    sampleToken: 'tok-skip',
  }));
  const feedback = vi.fn(async () => ({ applied: true }));
  const context = createHandlerContext('agent-skip', { decide, feedback }, estimator);

  const effect: InferEffect = {
    type: 'INFER',
    target: { providerId: 'p', capabilityId: 'm', contractId: 'c' },
    promptPrefixCount: 0,
    messages: makeHistory(5),
    config: { contextProfile: createProfile() },
  };

  const result = await manageContext(effect, context, [], async (req) => ({
    requestId: 'req-c',
    purpose: 'compaction',
    status: 'completed',
    request: req,
    result: { content: handoffFor(req), usage: { promptTokens: 50, completionTokens: 20 } },
    createdAt: 1,
    completedAt: 2,
  }));

  expect(decide).toHaveBeenCalledOnce();
  expect(result.plan?.steps).toHaveLength(0);
});

it('压缩后稳定度过 2 步触发正反馈 actual=1；重读被压缩文件触发负反馈 actual=0', async () => {
  const decide = vi.fn(async () => ({
    allow: true,
    score: 0.9,
    source: 'neural' as const,
    sampleToken: 'tok-ok',
  }));
  const feedback = vi.fn(async () => ({ applied: true, modelVersion: 2 }));

  const context = createHandlerContext('agent-settle-pos', { decide, feedback }, estimator);
  const initialMessages = makeHistory(6, '/tmp/dropped-secret.ts');
  const effect1: InferEffect = {
    type: 'INFER',
    target: { providerId: 'p', capabilityId: 'm', contractId: 'c' },
    promptPrefixCount: 0,
    messages: initialMessages,
    config: { contextProfile: createProfile() },
  };

  const callCompaction = async (req: InferEffect) => ({
    requestId: 'req-c1',
    purpose: 'compaction' as const,
    status: 'completed' as const,
    request: req,
    result: { content: handoffFor(req), usage: { promptTokens: 50, completionTokens: 20 } },
    createdAt: 1,
    completedAt: 2,
  });

  const res1 = await manageContext(effect1, context, [], callCompaction);
  expect(res1.plan?.steps.some((s) => s.kind === 'compact')).toBe(true);

  // 后续第 2 步（新增 2 条 assistant 消息且未重读被压缩文件）
  const laterMessages: Message[] = [
    ...initialMessages,
    { role: 'assistant', content: 'step +1' },
    { role: 'assistant', content: 'step +2' },
  ];
  const context2 = {
    ...context,
    compactions: [{ requestId: 'req-c1', coveredMessageCount: 6, compactedAt: 2 }],
  };
  await manageContext(
    { ...effect1, messages: laterMessages },
    context2,
    [],
    callCompaction,
  );
  expect(feedback).toHaveBeenCalledWith({
    gateId: 'context.compact',
    sampleToken: 'tok-ok',
    actual: 1,
  });

  // 负反馈分支：压缩后 1 步内重读了 /tmp/dropped-secret.ts
  feedback.mockClear();
  const negContext = createHandlerContext('agent-settle-neg', { decide, feedback }, estimator);
  await manageContext(effect1, negContext, [], callCompaction);
  const rereadMessages: Message[] = [
    ...initialMessages,
    {
      role: 'assistant',
      content: 're-reading dropped file',
      toolCalls: [{ id: 'c-reread', name: 'read_file', input: { path: '/tmp/dropped-secret.ts' } }],
    },
  ];
  await manageContext(
    { ...effect1, messages: rereadMessages },
    { ...negContext, compactions: [{ requestId: 'req-c1', coveredMessageCount: 6, compactedAt: 2 }] },
    [],
    callCompaction,
  );
  expect(feedback).toHaveBeenCalledWith({
    gateId: 'context.compact',
    sampleToken: 'tok-ok',
    actual: 0,
  });
});
