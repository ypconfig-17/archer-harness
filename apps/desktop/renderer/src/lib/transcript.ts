/** Turn 归属来自事实中的身份，不因排队消息或通知插入而改变。 */
import type { TokenUsage } from '@archer/contracts';
import { operationState } from './operation';
import { declaredPlan, isPlanDeclaration, planRecords, type PlanRecord } from './task-insights';
import { assistantText } from './format';
import type { EffectEntry, TimelineItem } from './conversation';

export interface TurnPresentation {
  startedAt?: number;
  endedAt?: number;
  operations: number;
  inferenceSteps: number;
  usage: TokenUsage;
  hasUsage: boolean;
  usageIncomplete: boolean;
  latestInputTokens?: number;
  models: string[];
  answer?: string;
  finalEffectId?: string;
}
export function turnPresentations(items: readonly TimelineItem[]): Map<string, TurnPresentation> {
  const turns = new Map<string, TurnPresentation>();
  const lastInference = new Map<string, EffectEntry>();
  for (const item of items) {
    if (!('turnId' in item) || !item.turnId) continue;
    let turn = turns.get(item.turnId);
    if (!turn) {
      turn = {
        operations: 0,
        inferenceSteps: 0,
        usage: { promptTokens: 0, completionTokens: 0 },
        hasUsage: false,
        usageIncomplete: false,
        models: [],
      };
      turns.set(item.turnId, turn);
    }
    if (item.kind === 'turn-start') turn.startedAt = item.at;
    if (item.kind === 'effect') {
      const entry = item.entry;
      if (entry.effectType !== 'INFER') {
        turn.operations++;
        continue;
      }
      lastInference.set(item.turnId, entry);
      turn.inferenceSteps++;
      if (entry.effect?.type === 'INFER') {
        const config = entry.effect.config;
        const route = [config?.provider, config?.model].filter(Boolean).join('/');
        if (route && !turn.models.includes(route)) turn.models.push(route);
      }
      for (const request of entry.inferenceRequests ?? []) {
        const usage = request.result?.usage;
        if (!usage) turn.usageIncomplete = true;
        if (request.purpose === 'agent') turn.latestInputTokens = usage?.promptTokens;
        for (const field of ['cacheReadTokens', 'cacheWriteTokens'] as const) {
          const value = usage?.[field];
          if (!turn.hasUsage && !turn.usageIncomplete) turn.usage[field] = value;
          else if (turn.usage[field] !== undefined && value !== undefined)
            turn.usage[field] += value;
          else delete turn.usage[field];
        }
        if (usage) {
          turn.hasUsage = true;
          turn.usage.promptTokens += usage.promptTokens;
          turn.usage.completionTokens += usage.completionTokens;
        }
      }
    }
    if (item.kind === 'turn-end') {
      turn.endedAt = item.fact.data.completedAt;
      if (item.fact.type === 'turn.completed') {
        const entry = lastInference.get(item.turnId);
        const end = entry?.end;
        const text =
          end?.type === 'effect.completed' && end.data.effectType === 'INFER'
            ? assistantText(end.data.result.content)
            : '';
        turn.answer = item.fact.data.summary || text || '任务已完成。';
        if (text === turn.answer) turn.finalEffectId = entry?.effectId;
      }
    }
  }
  return turns;
}

export function isHumanInteraction(entry: EffectEntry): boolean {
  return entry.effect?.type === 'CALL' && entry.effect.interaction === 'human';
}

export type ActivityItem = Extract<TimelineItem, { kind: 'effect' | 'notice' }>;
/** 阶段只记录阅读位置与标题：seq 取计划结果的提交序号，title 取当时的进行中步骤。 */
export interface PlanStage {
  seq: number;
  title: string;
}
export type TranscriptSection =
  | TimelineItem
  | {
      kind: 'activity';
      seq: number;
      turnId: string;
      items: ActivityItem[];
      stage?: PlanStage;
    };

/** 阶段随有效计划结果的提交推进。独立事件仍可断开工具片段，后续活动继续引用同一阶段。 */
export function activitySections(
  items: readonly TimelineItem[],
  pending?: { turnId: string; effectId: string },
  compact = false,
): TranscriptSection[] {
  const sections: TranscriptSection[] = [];
  const plans = planRecords(items.flatMap((item) => (item.kind === 'effect' ? [item.entry] : [])));
  const updates = compact
    ? items
        .flatMap((item) => {
          if (item.kind !== 'effect' || item.entry.endSeq === undefined) return [];
          const record = plans.get(item.entry.effectId);
          return record ? [{ seq: item.entry.endSeq, turnId: item.turnId, record }] : [];
        })
        .sort((a, b) => a.seq - b.seq)
    : [];
  const stages = new Map<string, { stage: PlanStage; plan: PlanRecord['plan'] }>();

  function applyPlanUpdate({ seq, turnId, record }: (typeof updates)[number]) {
    const index = record.plan.steps.findIndex((step) => step.status === 'in_progress');
    const step = record.plan.steps[index];
    if (!step) {
      stages.delete(turnId);
      return;
    }
    const current = stages.get(turnId);
    const preceding = current?.plan.steps[index];
    // 同一步骤内的纯进度更新、以及其他步骤或说明的变化，都沿用已有阶段，
    // 只有进行中的步骤换成另一条时才用提交序号建立新的阅读位置。
    if (
      current &&
      record.previous === current.plan &&
      preceding?.status === 'in_progress' &&
      preceding.text === step.text
    ) {
      current.plan = record.plan;
      return;
    }
    const stage = { seq, title: step.text };
    const previous = sections.at(-1);
    // 首个计划的声明行先于自己的结果提交；前面的片段若只有声明，就直接承接阶段，不另起空片段。
    if (
      previous?.kind === 'activity' &&
      previous.turnId === turnId &&
      !previous.stage &&
      previous.items.every((item) => item.kind === 'effect' && isPlanDeclaration(item.entry))
    ) {
      previous.stage = stage;
    } else {
      sections.push({ kind: 'activity', seq, turnId, items: [], stage });
    }
    stages.set(turnId, { stage, plan: record.plan });
  }

  let updateIndex = 0;
  for (const item of items) {
    // 即使用户先于计划结果提交了补充消息，也只在结果之后显示新的阶段。
    while (updates[updateIndex] && updates[updateIndex]!.seq < item.seq) {
      applyPlanUpdate(updates[updateIndex++]!);
    }
    // 纯进度更新只推进投影，创建与修订仍能从已有的计划历史查看。
    if (item.kind === 'effect' && plans.get(item.entry.effectId)?.kind === 'progress') continue;
    let ordinary = false;
    if (item.kind === 'notice') ordinary = item.tone === 'info';
    if (item.kind === 'effect') {
      const entry = item.entry;
      const isPending = item.turnId === pending?.turnId && entry.effectId === pending.effectId;
      ordinary = compact
        ? !isPending &&
          !isHumanInteraction(entry) &&
          !entry.humanRequest &&
          (entry.end?.type !== 'effect.unknown' || Boolean(entry.abandonedReason))
        : !isPending &&
          !declaredPlan(entry) &&
          !isHumanInteraction(entry) &&
          (!entry.humanRequest || entry.humanRequest.resumed) &&
          entry.end?.type !== 'effect.cancelled' &&
          !['error', 'warning'].includes(operationState(entry).tone);
    }
    if (
      !ordinary ||
      !('turnId' in item) ||
      !item.turnId ||
      (item.kind !== 'effect' && item.kind !== 'notice')
    ) {
      sections.push(item);
      continue;
    }
    const previous = sections.at(-1);
    const stage = stages.get(item.turnId)?.stage;
    if (
      previous?.kind === 'activity' &&
      previous.turnId === item.turnId &&
      previous.stage === stage
    ) {
      previous.items.push(item);
    } else {
      sections.push({
        kind: 'activity',
        seq: item.seq,
        turnId: item.turnId,
        items: [item],
        ...(stage && { stage }),
      });
    }
  }
  // 刚提交阶段切换、尚无后续工具或正文时也应立刻展示阶段。
  for (const update of updates.slice(updateIndex)) applyPlanUpdate(update);
  return sections;
}

/** 最近六个普通调用与其前置公开进度保持原序；终态才整体收敛，未知活跃状态不冒充结束。
 * 每个重要节点划出的片段单独计算窗口，因此折叠不会跨过补充输入或授权表单。
 */
export function activityWindow(items: readonly ActivityItem[], ended: boolean) {
  if (ended) return { earlier: items, recent: [] as readonly ActivityItem[] };
  const calls = items.flatMap((item, index) =>
    item.kind === 'effect' && item.entry.effectType !== 'INFER' ? [index] : [],
  );
  if (calls.length <= 6) return { earlier: [] as readonly ActivityItem[], recent: items };
  const previous = calls[calls.length - 7]!;
  return { earlier: items.slice(0, previous + 1), recent: items.slice(previous + 1) };
}

/** 只采用已提交的公开正文。截断与错误推理只供活动页诊断。 */
export function publicProgress(entry: EffectEntry) {
  const end = entry.end;
  if (
    end?.type !== 'effect.completed' ||
    end.data.effectType !== 'INFER' ||
    end.data.result.stopReason === 'length'
  )
    return '';
  return assistantText(end.data.result.content);
}

/** 每个连续片段独立收敛，跨用户输入、审批或待对账记录均保留原位置。
 * 工具开始不会顶掉上一句公开进展。只有收到新正文才用流式预览接替它。
 */
export function readingWindow(
  items: readonly ActivityItem[],
  current: boolean,
  finalEffectId?: string,
) {
  const rows: ActivityItem[] = [];
  let feedback: Extract<ActivityItem, { kind: 'effect' }> | undefined;
  for (const item of items) {
    if (item.kind === 'effect' && item.entry.effectType === 'INFER') {
      if (item.entry.effectId === finalEffectId || !publicProgress(item.entry)) continue;
      if (current && !item.entry.reviewCandidate) feedback = item;
    }
    rows.push(item);
  }
  return { rows, feedback };
}
