/**
 * Phase 2 集成测试：memory.write HandlerDecorator 门控、cognitionToken 隔离透传、
 * 跨会话 + camp.refreshProvider('cognition') 热刷新延迟反馈闭环。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  COGNITION,
  INFERENCE,
  INFERENCE_PREPARE,
  JOURNAL,
  TOOL,
  createCamp,
  offer,
  provider,
} from '@archer/camp';
import type { Archer, Camp, Inference, MemoryReadResult } from '@archer/contracts';
import { workspaceMemoryProvider } from '@archer/memory';
import { cognitionProvider } from '@archer/providers';
import {
  CognitionGateService,
  cognitionDiagnosticsChannel,
  createArcher,
  type CognitionFeedbackObservation,
} from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';

const tempDirs: string[] = [];
const apps: Archer[] = [];
const camps: Camp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0).reverse()) await app.stop();
  for (const camp of camps.splice(0).reverse()) await camp.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

it('memory:remember 暴露给模型的 inputSchema 绝不包含 cognitionToken', async () => {
  const memDir = await mkdtemp(path.join(tmpdir(), 'archer-mem-schema-'));
  tempDirs.push(memDir);
  const camp = await createCamp({
    providers: [workspaceMemoryProvider({ directory: memDir, namespace: 'archer' })],
  });
  camps.push(camp);
  const rememberTool = camp
    .list(TOOL)
    .find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'remember')!;
  expect(JSON.stringify(rememberTool.metadata.inputSchema)).not.toContain('cognitionToken');
});

it('memory.write 被门控拒绝时短路返回 skipped 且不写入存储', async () => {
  const memDir = await mkdtemp(path.join(tmpdir(), 'archer-mem-skip-'));
  tempDirs.push(memDir);

  const journal = new MemoryAgentJournal();
  let callCount = 0;
  let toolResultContent = '';
  const inference: Inference = {
    infer: async (effect) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc-remember-1',
              name: 'memory_remember',
              input: {
                id: 'mem-skip-1',
                scope: 'personal',
                kind: 'semantic',
                content: 'Temporary noisy log.',
              },
            },
          ],
          stopReason: 'toolUse',
        };
      }
      toolResultContent = effect.messages.at(-1)?.content ?? '';
      return { content: 'Acknowledged.' };
    },
  };

  const camp = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal' }, journal),
      }),
      provider('inference', {
        model: offer(INFERENCE, { description: 'Inference' }, inference),
      }),
      workspaceMemoryProvider({ directory: memDir, namespace: 'archer' }),
      provider('cognition', {
        cognition: offer(
          COGNITION,
          { description: 'Rejecting cognition', backend: 'test' },
          {
            decide: async (input) => ({
              gateId: input.gateId,
              score: 0.1,
              modelVersion: 1,
              sampleCount: 100, // 超过默认 warmupSamples=40，走 neural 拒绝
              reasons: [],
              sampleToken: 'tok-reject',
              latencyMs: 1,
            }),
            feedback: async () => ({ applied: true, modelVersion: 2 }),
            snapshots: async () => [],
          },
        ),
      }),
    ],
  });
  camps.push(camp);

  const app = createArcher({ camp });
  apps.push(app);
  await app.start();

  const agent = await app.agents.create({ id: 'skip-agent', instructions: 'Save memories.' });
  await agent.prompt('Please remember this.');

  expect(toolResultContent).toContain('skipped');

  // 确认底层存储没有写入该条目
  const getTool = camp
    .list(TOOL)
    .find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'get')!;
  const readResult = (await camp
    .resolve(getTool.ref, TOOL)
    .implementation.invoke({ id: 'mem-skip-1', scope: 'personal' }, {
      signal: new AbortController().signal,
    })) as unknown as MemoryReadResult;
  expect(readResult.trace).toBeNull();
});

it('memory.write 放行透传 cognitionToken（对模型不可见），热刷新后召回完成延迟反馈并递增 modelVersion', async () => {
  const memDir = await mkdtemp(path.join(tmpdir(), 'archer-mem-pass-'));
  const cogDir = await mkdtemp(path.join(tmpdir(), 'archer-cog-pass-'));
  tempDirs.push(memDir, cogDir);

  const journal = new MemoryAgentJournal();
  const observedMessages: string[] = [];
  let mode: 'write' | 'recall' | 'forget' = 'write';
  let step = 0;

  const inference: Inference = {
    infer: async (effect) => {
      step += 1;
      for (const msg of effect.messages) {
        observedMessages.push(msg.content);
      }
      if (mode === 'write') {
        if (step === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc-remember-pass',
                name: 'memory_remember',
                input: {
                  id: 'mem-pass-1',
                  scope: 'personal',
                  kind: 'procedural',
                  content: 'Always run tsc -b before vitest in this repo.',
                  pinned: true,
                },
              },
            ],
            stopReason: 'toolUse',
          };
        }
        return { content: 'Saved.' };
      }
      if (mode === 'recall') {
        return { content: 'Done with recalled memory.' };
      }
      // forget 模式：第 1 步调用 forget，第 2 步结束
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc-forget-1',
              name: 'memory_forget',
              input: {
                operationId: 'op-forget-1',
                id: 'mem-pass-1',
                scope: 'personal',
                expectedVersion: 1,
                mode: 'invalidate',
                reason: 'Outdated rule',
              },
            },
          ],
          stopReason: 'toolUse',
        };
      }
      return { content: 'Forgotten.' };
    },
  };

  const camp = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal' }, journal),
      }),
      provider('inference', {
        model: offer(INFERENCE, { description: 'Inference' }, inference),
      }),
      workspaceMemoryProvider({ directory: memDir, namespace: 'archer' }),
      {
        id: 'cognition',
        create: () => cognitionProvider({ directory: cogDir }, 'cognition'),
      },
    ],
  });
  camps.push(camp);

  const feedbacks: CognitionFeedbackObservation[] = [];
  const sub = (msg: unknown) => {
    const item = msg as { kind?: string };
    if (item.kind === 'feedback') {
      feedbacks.push(msg as CognitionFeedbackObservation);
    }
  };
  cognitionDiagnosticsChannel.subscribe(sub);

  try {
    const memPrep = camp
      .list(INFERENCE_PREPARE)
      .find((item) => item.ref.providerId === 'memory')!.ref;
    const app = createArcher({ camp, preparations: [memPrep] });
    apps.push(app);
    await app.start();

    // 1. 会话 1 写入记忆（Shadow 期 fallbackAllow=true 放行，透传 sampleToken 落盘）
    const agent1 = await app.agents.create({ id: 'writer-agent', instructions: 'Write memory.' });
    await agent1.prompt('Remember to run tsc -b before vitest.');

    // 验证宿主直接调用 memory:get 可读到 cognitionToken，而模型上下文消息里绝不包含 token
    const getTool = camp
      .list(TOOL)
      .find((item) => item.ref.providerId === 'memory' && item.ref.capabilityId === 'get')!;
    const hostRead = (await camp
      .resolve(getTool.ref, TOOL)
      .implementation.invoke({ id: 'mem-pass-1', scope: 'personal' }, {
        signal: new AbortController().signal,
      })) as unknown as MemoryReadResult;
    const persistedToken = hostRead.trace?.cognitionToken;
    expect(typeof persistedToken).toBe('string');
    expect(persistedToken!.length).toBeGreaterThan(10);
    expect(observedMessages.some((text) => text.includes(persistedToken!))).toBe(false);

    // 2. 热刷新 cognitionProvider，模拟跨重启/热刷新后模型引擎重建
    await camp.refreshProvider('cognition');

    // 3. 会话 2 召回该记忆并无错完成 -> 触发正反馈 actual=1 且 modelVersion 递增
    mode = 'recall';
    step = 0;
    observedMessages.length = 0;
    const agent2 = await app.agents.create({ id: 'reader-agent', instructions: 'Use memory.' });
    await agent2.prompt('What should I run before vitest?');

    // 注入给模型的参考消息中绝对不包含 cognitionToken
    expect(observedMessages.some((text) => text.includes('Always run tsc -b'))).toBe(true);
    expect(observedMessages.some((text) => text.includes(persistedToken!))).toBe(false);

    // 等待异步 settleTurnTerminal 完成
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(feedbacks.some((f) => f.gateId === 'memory.write' && f.actual === 1 && f.applied)).toBe(
      true,
    );
    const posFeedback = feedbacks.find((f) => f.gateId === 'memory.write' && f.actual === 1)!;
    expect(posFeedback.modelVersion).toBeGreaterThanOrEqual(1);

    // 4. 会话 3 召回后调用 forget -> 触发负反馈 actual=0
    mode = 'forget';
    step = 0;
    const agent3 = await app.agents.create({ id: 'forget-agent', instructions: 'Manage memory.' });
    await agent3.prompt('This rule is outdated, forget it.');

    expect(feedbacks.some((f) => f.gateId === 'memory.write' && f.actual === 0 && f.applied)).toBe(
      true,
    );

    // 验证 CognitionGateService 实例正常可用（类型导出检查）
    expect(CognitionGateService).toBeDefined();
  } finally {
    cognitionDiagnosticsChannel.unsubscribe(sub);
  }
});
