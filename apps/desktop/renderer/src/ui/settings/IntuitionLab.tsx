/** 独立直觉实验台：左输入（真实场景模拟器）+ 右透视（双轨对比 / 特征透视 / Before→After 现场纠偏）。 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FormField,
  NativeSelect,
  Switch,
  Textarea,
} from '@archer/ui';
import type {
  CognitionDecision,
  CognitionFeedbackReceipt,
  CognitionGateSnapshot,
  CognitionReport,
} from '@archer/contracts';
import { client } from '../../lib/api';

type ScenarioGateId = 'context.compact' | 'memory.write';

interface ScenarioPreset {
  id: string;
  label: string;
  f1: number;
  f2: number;
  text: string;
  expected: 0 | 1;
}

const PRESETS_BY_GATE: Record<ScenarioGateId, ScenarioPreset[]> = {
  'context.compact': [
    {
      id: 'compact-skip-error',
      label: '水位88%但连环报错（不该压）',
      f1: 0.88,
      f2: 3,
      text: 'TypeError: Cannot read properties of undefined，失败报错重试',
      expected: 0,
    },
    {
      id: 'compact-should-run',
      label: '刚修完Bug水位高（该压）',
      f1: 0.88,
      f2: 0,
      text: '对，测试全部通过，继续下一步',
      expected: 1,
    },
  ],
  'memory.write': [
    {
      id: 'memory-save-pref',
      label: '用户明确偏好（应该记住）',
      f1: 0.85,
      f2: 0.9,
      text: '记住，以后必须优先使用中文',
      expected: 1,
    },
    {
      id: 'memory-skip-noise',
      label: '临时调试报错（不要记住）',
      f1: 0.15,
      f2: 0.1,
      text: '帮我看下第 3 行 ENOENT 报错',
      expected: 0,
    },
  ],
};

const CHANNEL_LABELS: Record<string, string> = {
  confirmation: '确认肯定',
  rejection: '拒绝否定',
  correction: '纠正修改',
  instruction: '执行指令',
  constraint: '强约束',
  preference: '偏好习惯',
  retention: '记忆保留',
  forgetting: '遗忘忽略',
  recall: '历史召回',
  uncertainty: '不确定',
  tool_hard_error: '严重报错',
  tool_soft_warn: '警告重试',
};

const MEMORY_KEYWORDS = [
  '记住',
  '保存',
  '必须',
  '偏好',
  '以后',
  'remember',
  'save',
  'must',
  'prefer',
];

const DECISION_THRESHOLD = 0.5;

interface LearningDelta {
  beforeScore: number;
  afterScore: number;
  beforeVersion: number;
  afterVersion: number;
  surprise: number;
  actual: 0 | 1;
}

function formatBytes(bytes: number): string {
  if (Math.abs(bytes) < 1024) return `${bytes} B`;
  if (Math.abs(bytes) < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatPct(score: number): string {
  return `${(score * 100).toFixed(1)}%`;
}

function evaluateBaselineRule(
  gateId: string,
  f1: number,
  f2: number,
  textInput: string,
  matchedTokens: string[],
): { trigger: boolean; reason: string } {
  if (gateId === 'memory.write') {
    const normalized = textInput.toLowerCase();
    const matchedInTokens = matchedTokens.filter((t) =>
      MEMORY_KEYWORDS.includes(t.toLowerCase()),
    );
    const matchedInText = MEMORY_KEYWORDS.filter((kw) => normalized.includes(kw));
    const hits = Array.from(new Set([...matchedInTokens, ...matchedInText]));
    return hits.length > 0
      ? { trigger: true, reason: `命中显式记忆关键词（${hits.join('、')}），规则直接放行写入` }
      : { trigger: false, reason: '未命中显式记忆关键词，规则跳过写入' };
  }

  return f1 >= 0.8
    ? {
        trigger: true,
        reason: `水位 ${(f1 * 100).toFixed(0)}% >= 80%，老规则机械触发压缩${f2 > 0 ? '（忽略了正在连环报错）' : ''}`,
      }
    : {
        trigger: false,
        reason: `水位 ${(f1 * 100).toFixed(0)}% < 80%，规则暂不压缩`,
      };
}

function describeOnlineAuthority(gate?: CognitionGateSnapshot): string {
  if (!gate || gate.sampleCount < 40) {
    const count = gate?.sampleCount ?? 0;
    return `影子期（${count}/40 样本），线上仍听老办法，直觉网络只在旁路学习`;
  }
  if (gate.frozen) {
    return `已冻结（v${gate.modelVersion}），权重参数已彻底锁死，仅执行推理`;
  }
  return `已就绪（${gate.sampleCount} 样本 · v${gate.modelVersion}），可由直觉接管门控决策`;
}

function DecisionBadge({ trigger }: { trigger: boolean }) {
  return (
    <span
      style={{
        display: 'inline-block',
        whiteSpace: 'nowrap',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '12px',
        fontWeight: 600,
        backgroundColor: trigger ? 'rgba(22, 163, 74, 0.14)' : 'rgba(220, 38, 38, 0.12)',
        color: trigger ? '#15803d' : '#b91c1c',
      }}
    >
      {trigger ? '建议触发' : '建议跳过'}
    </span>
  );
}

export function IntuitionLab() {
  const queries = useQueryClient();
  const [selectedGateId, setSelectedGateId] = useState<string>('context.compact');

  // 左侧真实场景参数
  const [f1, setF1] = useState(0.88);
  const [f2, setF2] = useState(3);
  const [textInput, setTextInput] = useState(
    'TypeError: Cannot read properties of undefined，失败报错重试',
  );

  // 右侧 X 光透视与 Before -> After 纠偏对比
  const [lastDecision, setLastDecision] = useState<CognitionDecision | null>(null);
  const [lastReceipt, setLastReceipt] = useState<CognitionFeedbackReceipt | null>(null);
  const [learningDelta, setLearningDelta] = useState<LearningDelta | null>(null);
  const [report, setReport] = useState<CognitionReport | null>(null);
  const [copied, setCopied] = useState(false);

  const state = useQuery({
    queryKey: ['cognition-state'],
    queryFn: () => client.getCognitionState(),
    retry: false,
  });

  const persistedGates = state.data?.gates ?? [];
  const gateOptions = Array.from(
    new Set(['context.compact', 'memory.write', ...persistedGates.map((g) => g.gateId)]),
  );
  const activeGate = persistedGates.find((g) => g.gateId === selectedGateId);
  const isMemoryGate = selectedGateId === 'memory.write';
  const presets =
    PRESETS_BY_GATE[selectedGateId as ScenarioGateId] ?? PRESETS_BY_GATE['context.compact'];

  // 与 Runtime 保持完全一致的 5 维 L1 特征键集合，避免实验台试算触发 schemaHash 归档重建。
  const buildFeatures = (nextF1: number, nextF2: number): Record<string, number> =>
    isMemoryGate
      ? {
          contentLengthLog: Math.log1p(Math.max(1, Math.round(nextF1 * 200))),
          hasTags: 1,
          isPinned: nextF2 >= 0.5 ? 1 : 0,
          hasKey: nextF2 >= 0.5 ? 1 : 0,
          kindScore: nextF2 >= 0.5 ? 1 : 0.3,
        }
      : {
          contextRatio: nextF1,
          deltaTokensLog: 6.5,
          consecutiveFailures: nextF2,
          isWritePhase: 1,
          stepProgress: 0.4,
        };

  const textInspect = useQuery({
    queryKey: ['cognition-text-inspect', textInput.trim()],
    queryFn: () =>
      client.inspectCognitionText(
        textInput.trim() ? { userText: textInput.trim() } : undefined,
      ),
    retry: false,
  });

  const refresh = () => queries.invalidateQueries({ queryKey: ['cognition-state'] });

  // 拖动滑块、切换门控或修改文本时自动防抖实时推理
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const features = buildFeatures(f1, f2);
      void client
        .decideCognition({
          gateId: selectedGateId,
          sessionId: 'lab-session',
          features,
          ...(textInput.trim() ? { text: { userText: textInput.trim() } } : {}),
        })
        .then((decision) => {
          if (!cancelled) {
            setLastDecision(decision);
          }
        })
        .catch(() => undefined);
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selectedGateId, f1, f2, textInput]);

  const feedback = useMutation({
    mutationFn: async (actual: 0 | 1) => {
      const beforeDecision =
        lastDecision ??
        (await client.decideCognition({
          gateId: selectedGateId,
          sessionId: 'lab-session',
          features: buildFeatures(f1, f2),
          ...(textInput.trim() ? { text: { userText: textInput.trim() } } : {}),
        }));
      const receipt = await client.feedbackCognition({
        gateId: selectedGateId,
        sampleToken: beforeDecision.sampleToken,
        actual,
      });
      const afterDecision = await client.decideCognition({
        gateId: selectedGateId,
        sessionId: 'lab-session',
        features: buildFeatures(f1, f2),
        ...(textInput.trim() ? { text: { userText: textInput.trim() } } : {}),
      });
      return { beforeDecision, receipt, afterDecision, actual };
    },
    onSuccess: async ({ beforeDecision, receipt, afterDecision, actual }) => {
      setLastReceipt(receipt);
      setLastDecision(afterDecision);
      if (receipt.applied) {
        setLearningDelta({
          beforeScore: beforeDecision.score,
          afterScore: afterDecision.score,
          beforeVersion: beforeDecision.modelVersion,
          afterVersion: receipt.modelVersion ?? afterDecision.modelVersion,
          surprise: receipt.surprise ?? 0,
          actual,
        });
      }
      await refresh();
    },
  });

  const autoTeach = useMutation({
    mutationFn: async () => {
      const beforeDecision = await client.decideCognition({
        gateId: selectedGateId,
        sessionId: 'lab-session',
        features: buildFeatures(f1, f2),
        ...(textInput.trim() ? { text: { userText: textInput.trim() } } : {}),
      });
      let lastAppliedReceipt: CognitionFeedbackReceipt | null = null;
      for (let i = 0; i < 10; i += 1) {
        const preset = presets[i % presets.length]!;
        const d = await client.decideCognition({
          gateId: selectedGateId,
          sessionId: 'lab-auto',
          features: buildFeatures(preset.f1, preset.f2),
          text: { userText: preset.text },
        });
        const r = await client.feedbackCognition({
          gateId: selectedGateId,
          sampleToken: d.sampleToken,
          actual: preset.expected,
        });
        if (r.applied) {
          lastAppliedReceipt = r;
        }
      }
      const afterDecision = await client.decideCognition({
        gateId: selectedGateId,
        sessionId: 'lab-session',
        features: buildFeatures(f1, f2),
        ...(textInput.trim() ? { text: { userText: textInput.trim() } } : {}),
      });
      return { beforeDecision, lastAppliedReceipt, afterDecision };
    },
    onSuccess: async ({ beforeDecision, lastAppliedReceipt, afterDecision }) => {
      setLastDecision(afterDecision);
      if (lastAppliedReceipt) {
        setLastReceipt(lastAppliedReceipt);
        setLearningDelta({
          beforeScore: beforeDecision.score,
          afterScore: afterDecision.score,
          beforeVersion: beforeDecision.modelVersion,
          afterVersion: lastAppliedReceipt.modelVersion ?? afterDecision.modelVersion,
          surprise: lastAppliedReceipt.surprise ?? 0,
          actual: presets[0]?.expected ?? 1,
        });
      }
      await refresh();
    },
  });

  const toggleFreeze = useMutation({
    mutationFn: (frozen: boolean) =>
      client.freezeCognitionGate({ gateId: selectedGateId, frozen }),
    onSuccess: () => refresh(),
  });

  const generateReport = useMutation({
    mutationFn: () => client.reportCognition(),
    onSuccess: (nextReport) => setReport(nextReport),
  });

  const reset = useMutation({
    mutationFn: () => client.resetCognitionGate({ gateId: selectedGateId }),
    onSuccess: async () => {
      setLastDecision(null);
      setLastReceipt(null);
      setLearningDelta(null);
      setReport(null);
      await refresh();
    },
  });

  const applyPreset = (preset: ScenarioPreset) => {
    setF1(preset.f1);
    setF2(preset.f2);
    setTextInput(preset.text);
    setLearningDelta(null);
  };

  const handleGateChange = (nextGateId: string) => {
    setSelectedGateId(nextGateId);
    const nextPresets =
      PRESETS_BY_GATE[nextGateId as ScenarioGateId] ?? PRESETS_BY_GATE['context.compact'];
    const first = nextPresets[0]!;
    setF1(first.f1);
    setF2(first.f2);
    setTextInput(first.text);
    setLastDecision(null);
    setLastReceipt(null);
    setLearningDelta(null);
  };

  const hw = state.data?.hardware;
  const matchedTokens = textInspect.data?.matchedTokens ?? [];
  const baseline = evaluateBaselineRule(selectedGateId, f1, f2, textInput, matchedTokens);

  const deltaPct = learningDelta
    ? (learningDelta.afterScore - learningDelta.beforeScore) * 100
    : 0;

  return (
    <div className="settings-stack">
      {/* 顶部栏：门控切换 + 阶段状态 + 极简硬件胶囊 */}
      <Card>
        <CardContent className="settings-stack">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <FormField label="切换真实门控">
                <NativeSelect
                  aria-label="切换真实门控"
                  value={selectedGateId}
                  onChange={(event) => handleGateChange(event.target.value)}
                >
                  {gateOptions.map((id) => (
                    <option key={id} value={id}>
                      {id === 'context.compact'
                        ? 'context.compact（上下文压缩门控）'
                        : id === 'memory.write'
                          ? 'memory.write（记忆写入门控）'
                          : id}
                    </option>
                  ))}
                </NativeSelect>
              </FormField>
              <div role="status">
                <strong>状态：</strong>
                {activeGate
                  ? `${activeGate.sampleCount < 40 ? '影子期' : '已就绪'} (${activeGate.sampleCount}/40 样本 · v${activeGate.modelVersion})`
                  : '未启动 (0/40 样本 · v0)'}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              {activeGate && (
                <span>
                  权重 {formatBytes(activeGate.weightBytes)} · 平均推理{' '}
                  {activeGate.avgDecideMs.toFixed(3)} ms
                </span>
              )}
              <label>
                <Switch
                  label="冻结权重"
                  checked={Boolean(activeGate?.frozen)}
                  disabled={!activeGate || toggleFreeze.isPending}
                  onCheckedChange={(checked) => toggleFreeze.mutate(checked)}
                />{' '}
                冻结参数
              </label>
              <Button
                variant="secondary"
                size="sm"
                disabled={generateReport.isPending}
                onClick={() => generateReport.mutate()}
              >
                报告
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!activeGate || reset.isPending}
                onClick={() => reset.mutate()}
              >
                重置
              </Button>
            </div>
          </div>
          {state.error && <p role="alert">读取失败：{state.error.message}</p>}
        </CardContent>
      </Card>

      {/* 主工作区：真实场景模拟器 + 直觉大脑 X 光透视 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: '16px',
          alignItems: 'start',
        }}
      >
        <Card>
          <CardHeader>
            <CardTitle>真实场景模拟器</CardTitle>
          </CardHeader>
          <CardContent className="settings-stack">
            <div className="settings-actions">
              {presets.map((preset) => (
                <Button
                  key={preset.id}
                  variant="secondary"
                  size="sm"
                  onClick={() => applyPreset(preset)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>

            <FormField
              label={
                isMemoryGate
                  ? `失败后破局强度：${(f1 * 100).toFixed(0)}%`
                  : `上下文水位：${(f1 * 100).toFixed(0)}%`
              }
            >
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={f1}
                onChange={(event) => setF1(Number(event.target.value))}
              />
            </FormField>

            <FormField
              label={
                isMemoryGate
                  ? `用户纠正/偏好强度：${(f2 * 100).toFixed(0)}%`
                  : `连续报错数：${f2} 次`
              }
            >
              <input
                type="range"
                min={0}
                max={isMemoryGate ? 1 : 10}
                step={isMemoryGate ? 0.05 : 1}
                value={f2}
                onChange={(event) => setF2(Number(event.target.value))}
              />
            </FormField>

            <FormField label="最近报错 / 用户原话">
              <Textarea
                rows={3}
                placeholder="例如：记住，以后必须优先使用中文 / TypeError..."
                value={textInput}
                onChange={(event) => setTextInput(event.target.value)}
              />
            </FormField>

            <div className="settings-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={autoTeach.isPending || Boolean(activeGate?.frozen)}
                onClick={() => autoTeach.mutate()}
              >
                {autoTeach.isPending ? '教学中…' : '自动对照教学 10 轮'}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>直觉大脑 X 光透视</CardTitle>
          </CardHeader>
          <CardContent className="settings-stack">
            {/* 1. 双轨决策对比 */}
            <div className="settings-stack">
              <strong>1. 双轨决策对比</strong>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    padding: '10px',
                    borderRadius: '6px',
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <span>老办法（规则）</span>
                    <DecisionBadge trigger={baseline.trigger} />
                  </div>
                  <div style={{ fontSize: '12px', opacity: 0.85, marginTop: '6px' }}>
                    {baseline.reason}
                  </div>
                </div>

                <div
                  style={{
                    padding: '10px',
                    borderRadius: '6px',
                    border: '1px solid var(--border-subtle, #cbd5e1)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <span>直觉网络（v{lastDecision?.modelVersion ?? activeGate?.modelVersion ?? 0}）</span>
                    {lastDecision && (
                      <DecisionBadge trigger={lastDecision.score >= DECISION_THRESHOLD} />
                    )}
                  </div>
                  <div style={{ fontWeight: 600, marginTop: '6px' }}>
                    {lastDecision
                      ? `P(触发) = ${formatPct(lastDecision.score)}`
                      : '实时推理中…'}
                  </div>
                  <div style={{ fontSize: '12px', opacity: 0.85, marginTop: '4px' }}>
                    {lastDecision
                      ? `阈值 ${formatPct(DECISION_THRESHOLD)} · 本次耗时 ${lastDecision.latencyMs.toFixed(3)} ms`
                      : '调整左侧参数将自动实时推理'}
                  </div>
                </div>
              </div>
              <p role="status">当前线上听谁的：{describeOnlineAuthority(activeGate)}</p>
            </div>

            {/* 2. 大脑看到了什么 */}
            <div className="settings-stack">
              <strong>2. 大脑看到了什么</strong>
              <p>
                数值特征：
                {isMemoryGate
                  ? `破局强度 ${f1.toFixed(2)}、纠正强度 ${f2.toFixed(2)}`
                  : `上下文水位 ${(f1 * 100).toFixed(0)}%、连续报错 ${f2} 次`}
              </p>
              <p>
                文本命中关键词：
                {textInspect.isError
                  ? '词槽服务暂不可用（请重启桌面端加载最新后端路由）'
                  : textInspect.data?.hasLexiconMatch
                    ? matchedTokens.map((t) => `[${t}]`).join(' ')
                    : '未命中预置关键词'}
              </p>
            </div>

            {/* 3. 现场纠偏 */}
            <div className="settings-stack">
              <strong>3. 现场纠偏</strong>
              <div className="settings-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={feedback.isPending || Boolean(activeGate?.frozen)}
                  onClick={() => feedback.mutate(1)}
                >
                  教它：应该触发 (1)
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={feedback.isPending || Boolean(activeGate?.frozen)}
                  onClick={() => feedback.mutate(0)}
                >
                  教它：不该触发 (0)
                </Button>
              </div>

              {learningDelta && (
                <p role="status">
                  刚刚教学效果：P(触发) = {formatPct(learningDelta.beforeScore)} ──►{' '}
                  <strong>{formatPct(learningDelta.afterScore)}</strong>（
                  {deltaPct >= 0 ? '+' : ''}
                  {deltaPct.toFixed(1)}%，阈值 {formatPct(DECISION_THRESHOLD)}） · 权重 v
                  {learningDelta.beforeVersion} ──► v{learningDelta.afterVersion}
                </p>
              )}
              {lastReceipt && !lastReceipt.applied && (
                <p role="status">
                  未应用纠偏：
                  {lastReceipt.reason === 'frozen'
                    ? '模型已冻结，参数保持固定'
                    : lastReceipt.reason}
                </p>
              )}
            </div>

            {/* 底层调试细节折叠区 */}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12px', opacity: 0.75 }}>
                底层调试细节（张量 / 惊奇度 / 语义通道）
              </summary>
              <div className="settings-stack" style={{ marginTop: '8px', fontSize: '12px' }}>
                {hw && (
                  <p>
                    活跃张量：{hw.tensorCount}（{formatBytes(hw.tensorBytes)}） · 平均训练耗时：
                    {activeGate ? `${activeGate.avgTrainMs.toFixed(3)} ms` : '0.000 ms'}
                  </p>
                )}
                {learningDelta && <p>最近惊奇度（Surprise）：{learningDelta.surprise.toFixed(3)}</p>}
                <p>
                  语义通道：
                  {textInspect.data && textInspect.data.channels.length > 0
                    ? textInspect.data.channels
                        .map(
                          (c) =>
                            `${CHANNEL_LABELS[c.channel] ?? c.channel}(${c.value >= 0 ? '+' : ''}${c.value.toFixed(2)})`,
                        )
                        .join(' · ')
                    : '无显著语义通道（仅靠字形片段相似度参与计算）'}
                </p>
              </div>
            </details>
          </CardContent>
        </Card>
      </div>

      {report && (
        <Card>
          <CardHeader>
            <CardTitle>硬件资源与收敛评估报告</CardTitle>
          </CardHeader>
          <CardContent className="settings-stack">
            <ul>
              {report.budgets.map((item) => (
                <li key={item.name}>
                  [{item.passed ? '通过' : '超标'}] {item.name}：实测 {item.actual}（目标{' '}
                  {item.target}）
                </li>
              ))}
            </ul>
            <Textarea readOnly rows={14} value={report.markdown} />
            <div className="settings-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(report.markdown);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                {copied ? '已复制报告' : '复制 Markdown 报告'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
