/**
 * CognitionGateService 集成与降级测试：
 * 覆盖无 cognitionProvider 降级、异常静默降级、Shadow/Auto 路由、
 * 独立诊断通道（不写 AgentJournal）以及 camp.refreshProvider('cognition') 热刷新闭环。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { INFERENCE, JOURNAL, COGNITION, createCamp, offer, provider } from '@archer/camp';
import type { Archer, Camp, Inference } from '@archer/contracts';
import { cognitionProvider } from '@archer/providers';
import {
  CognitionGateService,
  cognitionDiagnosticsChannel,
  createArcher,
} from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';
import { handoffFor } from '../helpers/handoff';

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

it('不挂载 cognitionProvider 时静默降级到 fallbackAllow，且完整压缩流程零报错', async () => {
  const journal = new MemoryAgentJournal();
  let bounded = false;
  const measure: NonNullable<Inference['measure']> = (effect) => ({
    contextWindow: bounded ? 18_000 : 1_000_000,
    maxOutputTokens: 4096,
    estimatedInputTokens: Math.ceil(JSON.stringify(effect.messages).length / 4),
    method: 'test-estimator',
  });
  const inference: Inference = {
    measure,
    infer: async (effect) => {
      if (effect.messages.at(-1)?.content.startsWith('Summarize the conversation above')) {
        return { content: handoffFor(effect), usage: { promptTokens: 80, completionTokens: 10 } };
      }
      return {
        content: bounded ? 'Done.' : 'Detail '.repeat(400),
        usage: { promptTokens: 80, completionTokens: 10 },
      };
    },
  };

  const camp = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal.' }, journal),
      }),
      provider('inference', {
        model: offer(INFERENCE, { description: 'Inference.' }, inference),
      }),
    ],
  });
  camps.push(camp);

  // 直接验证 CognitionGateService 降级行为
  const gate = new CognitionGateService({ camp });
  const fallbackTrue = await gate.decide({
    gateId: 'context.compact',
    sessionId: 's1',
    features: { contextRatio: 0.9 },
    fallbackAllow: true,
  });
  expect(fallbackTrue).toEqual({ allow: true, source: 'fallback', sampleToken: null });
  expect(
    await gate.feedback({ gateId: 'context.compact', sampleToken: null, actual: 1 }),
  ).toEqual({ applied: false });

  // 验证完整 Archer 运行（无 cognitionProvider）正常触发压缩且 journal 中无 cognition 事件
  const app = createArcher({ camp });
  apps.push(app);
  await app.start();
  const agent = await app.agents.create({ id: 'fallback-agent', instructions: 'Be concise.' });
  for (let i = 0; i < 10; i++) await agent.prompt(`Goal ${i}`);
  bounded = true;
  await agent.prompt('Goal 10', { limits: { tokenBudget: 200 } });

  const events = await journal.read('fallback-agent');
  expect(events.some((item) => item.fact.event.type.includes('cognition'))).toBe(false);
});

it('COGNITION 内部抛错时静默降级并通知诊断通道与 onError', async () => {
  const camp = await createCamp({
    providers: [
      provider('broken-cognition', {
        cognition: offer(
          COGNITION,
          { description: 'Broken cognition', backend: 'test' },
          {
            decide: async () => {
              throw new Error('engine crashed');
            },
            feedback: async () => {
              throw new Error('feedback crashed');
            },
            snapshots: async () => [],
          },
        ),
      }),
    ],
  });
  camps.push(camp);

  const onError = vi.fn();
  const observed: unknown[] = [];
  const sub = (msg: unknown) => observed.push(msg);
  cognitionDiagnosticsChannel.subscribe(sub);
  try {
    const gate = new CognitionGateService({ camp, onError });
    const decision = await gate.decide({
      gateId: 'context.compact',
      sessionId: 's1',
      features: { contextRatio: 0.9 },
      fallbackAllow: false,
    });
    expect(decision).toEqual({ allow: false, source: 'fallback', sampleToken: null });

    const receipt = await gate.feedback({
      gateId: 'context.compact',
      sampleToken: 'fake-token',
      actual: 1,
    });
    expect(receipt).toEqual({ applied: false });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(observed.some((item) => (item as { kind?: string }).kind === 'error')).toBe(true);
  } finally {
    cognitionDiagnosticsChannel.unsubscribe(sub);
  }
});

it('Shadow 期对外保底但保留 sampleToken；达到 warmupSamples 后转正为 neural', async () => {
  let sampleCount = 5;
  const camp = await createCamp({
    providers: [
      provider('cognition', {
        cognition: offer(
          COGNITION,
          { description: 'Test cognition', backend: 'test' },
          {
            decide: async (input) => ({
              gateId: input.gateId,
              score: 0.2,
              modelVersion: 1,
              sampleCount,
              reasons: [],
              sampleToken: 'tok-123',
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

  const gate = new CognitionGateService({
    camp,
    defaultPolicy: { mode: 'auto', warmupSamples: 40, threshold: 0.5 },
  });

  // 冷启动期：score=0.2 < 0.5，但因 sampleCount=5 < 40，对外保底返回 fallbackAllow=true，且保留 sampleToken
  const shadowDecision = await gate.decide({
    gateId: 'context.compact',
    sessionId: 's1',
    features: { contextRatio: 0.9 },
    fallbackAllow: true,
  });
  expect(shadowDecision).toEqual({
    allow: true,
    score: 0.2,
    source: 'shadow',
    sampleToken: 'tok-123',
  });

  // 达标转正：sampleCount=45 >= 40，score=0.2 < 0.5，由模型接管返回 allow=false
  sampleCount = 45;
  const neuralDecision = await gate.decide({
    gateId: 'context.compact',
    sessionId: 's1',
    features: { contextRatio: 0.9 },
    fallbackAllow: true,
  });
  expect(neuralDecision).toEqual({
    allow: false,
    score: 0.2,
    source: 'neural',
    sampleToken: 'tok-123',
  });
});

it('camp.refreshProvider 热刷新后，仍可通过无状态 sampleToken 完成反馈训练且 modelVersion 递增', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'archer-cognition-refresh-'));
  tempDirs.push(dir);

  const camp = await createCamp({
    providers: [
      {
        id: 'cognition',
        create: () => cognitionProvider({ directory: dir }, 'cognition'),
      },
    ],
  });
  camps.push(camp);

  const gate = new CognitionGateService({ camp });
  const decision = await gate.decide({
    gateId: 'context.compact',
    sessionId: 'refresh-session',
    features: {
      contextRatio: 0.88,
      deltaTokensLog: 8.5,
      consecutiveFailures: 0,
      isWritePhase: 1,
      stepProgress: 0.4,
    },
    fallbackAllow: true,
  });
  expect(decision.sampleToken).toBeTruthy();

  // 执行热刷新（重建 cognitionProvider 实例并从磁盘重新加载引擎状态）
  await camp.refreshProvider('cognition');

  const receipt = await gate.feedback({
    gateId: 'context.compact',
    sampleToken: decision.sampleToken,
    actual: 1,
  });
  expect(receipt.applied).toBe(true);
  expect(receipt.modelVersion).toBeGreaterThanOrEqual(1);
});

it('多 COGNITION 候选未显式指定 ref 时拒绝猜测并降级，指定 ref 后精确解析', async () => {
  const makeCognition = (id: string, score: number) =>
    provider(id, {
      cognition: offer(
        COGNITION,
        { description: id, backend: 'test' },
        {
          decide: async (input) => ({
            gateId: input.gateId,
            score,
            modelVersion: 1,
            sampleCount: 100,
            reasons: [],
            sampleToken: `tok-${id}`,
            latencyMs: 1,
          }),
          feedback: async () => ({ applied: true, modelVersion: 2 }),
          snapshots: async () => [],
        },
      ),
    });

  const camp = await createCamp({
    providers: [makeCognition('cog-a', 0.1), makeCognition('cog-b', 0.9)],
  });
  camps.push(camp);

  const onError = vi.fn();
  const ambiguousGate = new CognitionGateService({ camp, onError });
  const fallback = await ambiguousGate.decide({
    gateId: 'context.compact',
    sessionId: 's1',
    features: { contextRatio: 0.9 },
    fallbackAllow: false,
  });
  expect(fallback).toEqual({ allow: false, source: 'fallback', sampleToken: null });
  expect(onError).toHaveBeenCalledOnce();

  const refB = camp.list(COGNITION).find((item) => item.ref.providerId === 'cog-b')!.ref;
  const explicitGate = new CognitionGateService({ camp, ref: refB });
  const neural = await explicitGate.decide({
    gateId: 'context.compact',
    sessionId: 's1',
    features: { contextRatio: 0.9 },
    fallbackAllow: false,
  });
  expect(neural).toEqual({
    allow: true,
    score: 0.9,
    source: 'neural',
    sampleToken: 'tok-cog-b',
  });
});
