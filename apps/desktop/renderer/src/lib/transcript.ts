/** Turn 归属来自事实中的身份，不因排队消息或通知插入而改变。 */
import type { TokenUsage } from '@archer/contracts';
import { operationState } from './operation';
import {
  declaredActivity,
  declaredPlan,
  isActivityDeclaration,
  planRecords,
} from './task-insights';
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
        if (!isActivityDeclaration(entry)) turn.operations++;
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
/** 活动分段由模型显式声明的工作目标驱动；未声明前使用默认活动承载全部过程。 */
export interface ActivityStage {
  activityId: string;
  name: string;
  status: string;
  summary?: string;
  settled?: boolean;
  startedAt?: number;
  endedAt?: number;
}
export type TranscriptSection =
  | TimelineItem
  | {
      kind: 'activity';
      seq: number;
      turnId: string;
      items: ActivityItem[];
      activity?: ActivityStage;
    };

/**
 * 活动分段只由显式 Activity 声明切换，不再按 LLM 回复次数、工具数量或普通计划变化切分。
 * - Turn 开始后若尚未调用 Activity，普通过程归入默认活动；
 * - 首次 Activity 声明接管默认活动，不额外新建节点；
 * - 同活动更新原地刷新状态与摘要，仅明确切换目标时固化旧活动并开启新活动；
 * - Activity 工具自身属于展示控制操作，不进入过程列表。
 */
export function activitySections(
  items: readonly TimelineItem[],
  pending?: { turnId: string; effectId: string },
  compact = false,
): TranscriptSection[] {
  const sections: TranscriptSection[] = [];
  const plans = planRecords(items.flatMap((item) => (item.kind === 'effect' ? [item.entry] : [])));
  const activeByTurn = new Map<string, Extract<TranscriptSection, { kind: 'activity' }>>();

  function ensureTurnActivity(seq: number, turnId: string) {
    const previous = sections.at(-1);
    if (previous?.kind === 'activity' && previous.turnId === turnId) {
      activeByTurn.set(turnId, previous);
      return previous;
    }
    const existing = activeByTurn.get(turnId);
    const inherited = existing?.activity;
    const created: Extract<TranscriptSection, { kind: 'activity' }> = {
      kind: 'activity',
      seq,
      turnId,
      items: [],
      ...(inherited ? { activity: { ...inherited } } : {}),
    };
    sections.push(created);
    activeByTurn.set(turnId, created);
    return created;
  }

  for (const item of items) {
    // 纯进度更新只推进计划进度，不进入过程列表也不触发活动分段。
    if (item.kind === 'effect' && plans.get(item.entry.effectId)?.kind === 'progress') continue;

    if (item.kind === 'effect' && isActivityDeclaration(item.entry)) {
      if (!compact) {
        sections.push(item);
        continue;
      }
      const declared = declaredActivity(item.entry);
      if (!declared || !item.turnId) continue;

      const current = activeByTurn.get(item.turnId);
      const startedAt = item.entry.startedAt ?? item.entry.createdAt;
      const completedAt = startedAt;

      if (!current) {
        const created: Extract<TranscriptSection, { kind: 'activity' }> = {
          kind: 'activity',
          seq: item.seq,
          turnId: item.turnId,
          items: [],
          activity: {
            activityId: declared.activityId,
            name: declared.name,
            status: declared.status,
            ...(declared.summary !== undefined ? { summary: declared.summary } : {}),
            startedAt,
          },
        };
        sections.push(created);
        activeByTurn.set(item.turnId, created);
        continue;
      }

      if (!current.activity) {
        // 首次 Activity 声明接管默认活动，保留此前已发生的工具与进展归属。
        const firstItem = current.items[0];
        const firstStart =
          firstItem?.kind === 'effect'
            ? (firstItem.entry.startedAt ?? firstItem.entry.createdAt)
            : undefined;
        current.activity = {
          activityId: declared.activityId,
          name: declared.name,
          status: declared.status,
          ...(declared.summary !== undefined ? { summary: declared.summary } : {}),
          startedAt: firstStart ?? startedAt,
        };
        continue;
      }

      if (!declared.isNew && current.activity.activityId === declared.activityId) {
        // 同一活动的普通更新：原地更新状态与摘要。
        current.activity = {
          ...current.activity,
          name: declared.name,
          status: declared.status,
          ...(declared.summary !== undefined ? { summary: declared.summary } : {}),
        };
        continue;
      }

      // 明确切换主要目标：固化旧活动并开启新活动。
      current.activity = { ...current.activity, settled: true, endedAt: completedAt };
      const nextSection: Extract<TranscriptSection, { kind: 'activity' }> = {
        kind: 'activity',
        seq: item.seq,
        turnId: item.turnId,
        items: [],
        activity: {
          activityId: declared.activityId,
          name: declared.name,
          status: declared.status,
          ...(declared.summary !== undefined ? { summary: declared.summary } : {}),
          startedAt,
        },
      };
      sections.push(nextSection);
      activeByTurn.set(item.turnId, nextSection);
      continue;
    }

    let ordinary = false;
    if (item.kind === 'notice') ordinary = item.tone === 'info';
    if (item.kind === 'effect') {
      const entry = item.entry;
      const isPending = item.turnId === pending?.turnId && entry.effectId === pending.effectId;
      ordinary = compact
        ? // 已回答的询问、已授权的命令回到运行行内按原序阅读；只有仍等待用户处理的记录留在行外。
          !isPending &&
          (!isHumanInteraction(entry) || entry.end !== undefined) &&
          (!entry.humanRequest || entry.humanRequest.resumed || entry.end !== undefined) &&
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
    const target = ensureTurnActivity(item.seq, item.turnId);
    target.items.push(item);
  }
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
