/** 策略链只按声明顺序选择第一个启用且满足触发线的步骤。 */
import { expect, it } from 'vitest';
import type { ContextMetrics, ContextProfile, ContextStep } from '@archer/contracts';
import { effectiveWindowLimit, recentTargetTokens, selectContextStep } from '@archer/handler';

type CompactStep = Extract<ContextStep, { kind: 'compact' }>;
function compact(id: string, params: Partial<CompactStep['params']> = {}): CompactStep {
  return {
    kind: 'compact',
    id,
    enabled: true,
    params: {
      reserveTokens: 10_000,
      growthTokens: 100_000,
      keepRecentTokens: 20_000,
      summaryBudgetTokens: 0,
      ...params,
    },
  };
}
function trim(id: string): ContextStep {
  return {
    kind: 'trim-tool-results',
    id,
    enabled: true,
    params: { minSavingsRatio: 0.1 },
  };
}
function profile(steps: ContextStep[], targetWindowTokens?: number): ContextProfile {
  return {
    version: 1,
    id: 'custom-chain',
    name: '链式配置',
    description: '',
    revision: 1,
    ...(targetWindowTokens === undefined ? {} : { targetWindowTokens }),
    steps,
  };
}
const metrics: ContextMetrics = {
  estimatedInputTokens: 80_000,
  inputLimit: 88_000,
  historyMessages: 12,
  uncoveredTokens: 30_000,
};

it('按声明顺序选择第一个启用且命中触发线的步骤', () => {
  const first = compact('compact-1');
  const second = compact('compact-2');
  expect(selectContextStep(profile([first, second]), metrics)).toMatchObject({
    step: { id: 'compact-1' },
    reason: 'capacity',
  });
  expect(selectContextStep(profile([{ ...first, enabled: false }, second]), metrics)).toMatchObject(
    { step: { id: 'compact-2' } },
  );
  expect(
    selectContextStep(profile([first, second]), metrics, new Set(['compact-1'])),
  ).toMatchObject({ step: { id: 'compact-2' } });
});

it('工具结果节选在容量线提前启动，低占用保持原文', () => {
  expect(selectContextStep(profile([trim('trim-1')]), metrics)).toMatchObject({
    reason: 'capacity',
  });
  expect(
    selectContextStep(profile([trim('trim-1')]), { ...metrics, estimatedInputTokens: 74_800 }),
  ).toBeUndefined();
  expect(
    selectContextStep(profile([trim('trim-1')]), { ...metrics, estimatedInputTokens: 88_001 }),
  ).toMatchObject({ step: { id: 'trim-1' }, reason: 'overflow' });
});

it('大窗口工作区封顶同时约束工具节选线、摘要容量线与近期原文保护上限', () => {
  const capped = profile(
    [trim('trim-1'), compact('compact-1', { reserveTokens: 10_000, keepRecentTokens: 50_000 })],
    160_000,
  );
  expect(effectiveWindowLimit(capped, 596_000)).toBe(160_000);
  expect(
    selectContextStep(capped, {
      estimatedInputTokens: 136_001,
      inputLimit: 596_000,
      historyMessages: 40,
    }),
  ).toMatchObject({ step: { id: 'trim-1' }, reason: 'capacity' });
  expect(
    recentTargetTokens(
      compact('compact-1', { keepRecentTokens: 50_000 }),
      { estimatedInputTokens: 140_000, inputLimit: 596_000, historyMessages: 40 },
      capped,
    ),
  ).toBe(40_000);
});

it('近期原文目标同时受绝对参数和输入额度 25% 的限制', () => {
  const step = compact('compact-1', { keepRecentTokens: 50_000 });
  expect(recentTargetTokens(step, metrics)).toBe(22_000);
  expect(recentTargetTokens(step, { ...metrics, inputLimit: 400_000 })).toBe(50_000);
});
