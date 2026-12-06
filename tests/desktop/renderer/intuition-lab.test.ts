// @vitest-environment jsdom
/** 桌面端直觉实验台界面测试：实时推理、P(触发) 与阈值展示、多行报错输入与 Before→After 纠偏。 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { IntuitionLab } from '../../../apps/desktop/renderer/src/ui/settings/IntuitionLab';
import { client } from '../../../apps/desktop/renderer/src/lib/api';

vi.mock('../../../apps/desktop/renderer/src/lib/api', () => ({
  client: {
    getCognitionState: vi.fn(),
    decideCognition: vi.fn(),
    feedbackCognition: vi.fn(),
    benchmarkCognitionGate: vi.fn(),
    reportCognition: vi.fn(),
    resetCognitionGate: vi.fn(),
    freezeCognitionGate: vi.fn(),
    probeCognitionSurface: vi.fn(),
    inspectCognitionText: vi.fn(),
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let queries: QueryClient;
afterEach(async () => {
  await act(async () => root?.unmount());
  queries?.clear();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find(
    (item) => item.textContent === text,
  )!;
  expect(button).toBeDefined();
  await act(async () => button.click());
  await flush();
}

it('支持自动实时推理、多行文本透视、P(触发) 与 Before→After 纠偏对比', async () => {
  const baseHardware = {
    tensorCount: 22,
    tensorBytes: 5460,
    processMemory: {
      rssBytes: 64 * 1024 * 1024,
      heapUsedBytes: 24 * 1024 * 1024,
      heapTotalBytes: 32 * 1024 * 1024,
      externalBytes: 1024 * 1024,
      arrayBuffersBytes: 512 * 1024,
    },
    memoryDeltaBytes: { rssDeltaBytes: 1024, heapUsedDeltaBytes: 512 },
    cpuUsage: { userMs: 1.2, systemMs: 0.3, eluUtilization: 0.01 },
    recentAccuracy: null,
    baselineAccuracy: null,
  };
  const gateSnapshot = {
    gateId: 'context.compact',
    schemaHash: 'abcd1234abcd1234',
    backend: 'tfjs-core-cpu-mlp',
    inputDim: 14,
    parameterCount: 257,
    weightBytes: 1028,
    modelVersion: 10,
    sampleCount: 10,
    trainSteps: 10,
    replayBufferSize: 10,
    lastLoss: 0.25,
    avgDecideMs: 0.09,
    avgTrainMs: 0.4,
    frozen: false,
  };

  let trained = false;
  vi.mocked(client.getCognitionState).mockResolvedValue({
    gates: [gateSnapshot],
    hardware: baseHardware,
  });
  vi.mocked(client.inspectCognitionText).mockResolvedValue({
    matchedTokens: ['失败', '报错', '重试'],
    hasLexiconMatch: true,
    channels: [{ channel: 'tool_hard_error', value: 0.76 }],
    projectionMode: 'lexicon-fallback',
  });
  vi.mocked(client.decideCognition).mockImplementation(async () => ({
    gateId: 'context.compact',
    score: trained ? 0.18 : 0.62,
    modelVersion: trained ? 11 : 10,
    sampleCount: trained ? 11 : 10,
    reasons: [],
    sampleToken: trained ? 'token-2' : 'token-1',
    latencyMs: 0.09,
  }));
  vi.mocked(client.feedbackCognition).mockImplementation(async () => {
    trained = true;
    return {
      applied: true,
      surprise: 0.62,
      loss: 0.21,
      modelVersion: 11,
    };
  });
  vi.mocked(client.reportCognition).mockResolvedValue({
    generatedAt: Date.now(),
    gates: [gateSnapshot],
    hardware: { ...baseHardware, recentAccuracy: 0.9, baselineAccuracy: 0.5 },
    budgets: [{ name: '单门控前向延迟', actual: '0.090 ms', target: '<= 5.000 ms', passed: true }],
    markdown: '# @archer/cognition 硬件与直觉门控报告',
  });

  queries = new QueryClient();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: queries }, createElement(IntuitionLab)));
  });
  // 等待 100ms 防抖实时推理自动完成
  await flush(150);

  expect(host.textContent).toContain('真实场景模拟器');
  expect(host.textContent).toContain('直觉大脑 X 光透视');
  expect(host.textContent).toContain('1. 双轨决策对比');
  expect(host.textContent).toContain('P(触发) = 62.0%');
  expect(host.textContent).toContain('阈值 50.0%');
  expect(host.textContent).toContain('memory.write（记忆写入门控）');
  expect(vi.mocked(client.decideCognition).mock.calls[0]?.[0].features).toEqual({
    contextRatio: 0.88,
    deltaTokensLog: 6.5,
    consecutiveFailures: 3,
    isWritePhase: 1,
    stepProgress: 0.4,
  });
  expect(host.querySelector('textarea')).not.toBeNull();

  await click('教它：不该触发 (0)');
  expect(host.textContent).toContain('P(触发) = 62.0% ──► 18.0%');
  expect(host.textContent).toContain('v10 ──► v11');

  await click('报告');
  expect(host.textContent).toContain('硬件资源与收敛评估报告');
});
