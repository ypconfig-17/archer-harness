/** @archer/cognition 核心不变量与 Camp COGNITION 契约测试 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { COGNITION, createCamp, TOOL } from '@archer/camp';
import {
  CognitionEngine,
  InMemoryStorageAdapter,
  TfjsMlpBackend,
  tfMemoryStats,
} from '@archer/cognition';
import { NodeFsStorageAdapter } from '@archer/cognition/storage/node';
import { cognitionProvider } from '@archer/providers';

it('TfjsMlpBackend 连续 200 次 forward + trainBatch 零张量泄漏', async () => {
  const backend = await TfjsMlpBackend.create({
    inputDim: 6,
    hiddenDims: [16],
    outputDim: 1,
    learningRate: 0.005,
  });

  const sample = Float32Array.from([0.8, 0.2, 0.9, 0.1, 0.5, 0.4]);
  const targets = Float32Array.from([1]);

  // 预热一次以分配 Adam 优化器一阶/二阶矩状态张量
  backend.forward(sample);
  backend.trainBatch({ inputs: [sample], targets });

  const baselineTensors = tfMemoryStats().tensorCount;

  for (let i = 0; i < 200; i += 1) {
    const score = backend.forward(sample).scores[0]!;
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
    const loss = backend.trainBatch({ inputs: [sample], targets });
    expect(Number.isFinite(loss)).toBe(true);
  }

  expect(tfMemoryStats().tensorCount).toBe(baselineTensors);
  backend.dispose();
});

it('decide() 后销毁并重建引擎，凭旧 sampleToken 调用 feedback() 仍成功并递增 modelVersion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'archer-cognition-reopen-'));
  try {
    const storage1 = new NodeFsStorageAdapter(dir);
    const engine1 = new CognitionEngine({ storage: storage1 });

    const decision = await engine1.decide({
      gateId: 'gate.alpha',
      sessionId: 's1',
      features: { pressure: 0.9, streak: 0.3 },
      text: { userText: '请记住这个偏好' },
    });
    expect(decision.modelVersion).toBe(0);
    expect(decision.sampleToken.length).toBeGreaterThan(10);

    // 首次 decide 后立即触发一次反馈，确保检查点落盘；再验证跨实例旧 token 仍可继续学习
    const firstReceipt = await engine1.feedback({
      gateId: 'gate.alpha',
      sampleToken: decision.sampleToken,
      actual: 1,
    });
    expect(firstReceipt.applied).toBe(true);
    expect(firstReceipt.modelVersion).toBe(1);

    await engine1.close();

    // 使用新引擎实例冷启动，不调用 decide()，直接用旧 sampleToken 提交 feedback()
    const storage2 = new NodeFsStorageAdapter(dir);
    const engine2 = new CognitionEngine({ storage: storage2 });

    const secondReceipt = await engine2.feedback({
      gateId: 'gate.alpha',
      sampleToken: decision.sampleToken,
      actual: 1,
    });
    expect(secondReceipt.applied).toBe(true);
    expect(secondReceipt.modelVersion).toBe(2);

    const snaps = await engine2.snapshots();
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.gateId).toBe('gate.alpha');
    expect(snaps[0]?.modelVersion).toBe(2);

    await engine2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('L1 特征键集合变更时自动归档旧检查点，旧 sampleToken 返回 schema_mismatch 且不抛异常', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'archer-cognition-schema-'));
  try {
    const storage = new NodeFsStorageAdapter(dir);
    const engine = new CognitionEngine({ storage });

    const oldDecision = await engine.decide({
      gateId: 'gate.beta',
      sessionId: 's1',
      features: { a: 0.5, b: 0.8 },
    });
    const initReceipt = await engine.feedback({
      gateId: 'gate.beta',
      sampleToken: oldDecision.sampleToken,
      actual: 1,
    });
    expect(initReceipt.applied).toBe(true);

    // 新增 L1 特征键 `c`，触发 Schema 指纹变更与旧检查点归档
    const newDecision = await engine.decide({
      gateId: 'gate.beta',
      sessionId: 's1',
      features: { a: 0.5, b: 0.8, c: 0.2 },
    });
    expect(newDecision.modelVersion).toBe(0);

    const files = await readdir(dir);
    expect(files.some((name) => name.endsWith('.bak.json'))).toBe(true);

    // 旧 sampleToken 必须安全拒绝，不能抛异常
    const staleReceipt = await engine.feedback({
      gateId: 'gate.beta',
      sampleToken: oldDecision.sampleToken,
      actual: 0,
    });
    expect(staleReceipt).toEqual({
      applied: false,
      reason: 'schema_mismatch',
    });

    await engine.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('cognitionProvider 通过 Camp COGNITION 契约暴露能力且零 LLM TOOL 暴露', async () => {
  const storage = new InMemoryStorageAdapter();
  const camp = await createCamp({
    providers: [cognitionProvider({ engine: new CognitionEngine({ storage }) })],
  });

  try {
    expect(camp.list(TOOL)).toHaveLength(0);
    const entries = camp.list(COGNITION);
    expect(entries).toHaveLength(1);

    const resolved = camp.resolve(entries[0]!.ref, COGNITION);
    const decision = await resolved.implementation.decide({
      gateId: 'camp.gate',
      sessionId: 's-camp',
      features: { x: 0.7, y: 0.1 },
    });
    const receipt = await resolved.implementation.feedback({
      gateId: 'camp.gate',
      sampleToken: decision.sampleToken,
      actual: 1,
    });
    expect(receipt.applied).toBe(true);
    expect(receipt.modelVersion).toBe(1);

    const snaps = await resolved.implementation.snapshots();
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.gateId).toBe('camp.gate');
  } finally {
    await camp.close();
  }
});

it('支持 2D 决策面采样、文字解析透视与权重冻结锁定', async () => {
  const storage = new InMemoryStorageAdapter();
  const engine = new CognitionEngine({ storage });
  try {
    const inspected = engine.inspectText({ userText: '记住，以后必须优先使用中文' });
    expect(inspected.hasLexiconMatch).toBe(true);
    expect(inspected.matchedTokens).toContain('记住');
    expect(inspected.channels.some((c) => c.channel === 'retention')).toBe(true);

    const surface = await engine.probeSurface({
      gateId: 'lab.surface',
      gridSize: 6,
      xKey: 'pressure',
      yKey: 'ratio',
      fixedFeatures: { streak: 0.2 },
    });
    expect(surface.scores).toHaveLength(6);
    expect(surface.scores[0]).toHaveLength(6);

    const d1 = await engine.decide({
      gateId: 'lab.surface',
      sessionId: 's1',
      features: { pressure: 0.8, ratio: 0.8, streak: 0.2 },
    });
    await engine.setGateFrozen('lab.surface', true);
    const frozenReceipt = await engine.feedback({
      gateId: 'lab.surface',
      sampleToken: d1.sampleToken,
      actual: 1,
    });
    expect(frozenReceipt).toEqual({
      applied: false,
      reason: 'frozen',
      modelVersion: 0,
    });
  } finally {
    await engine.close();
  }
});
