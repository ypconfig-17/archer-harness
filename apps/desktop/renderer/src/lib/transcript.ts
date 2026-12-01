/** Turn 归属来自事实中的身份，不因排队消息或通知插入而改变。 */
import type { TaskActivity, TokenUsage } from '@archer/contracts';
import { operationState } from './operation';
import {
  declaredActivity,
  declaredPlan,
  isActivityDeclaration,
  isPlanDeclaration,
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
  /** 每次进入一个目标以其提交序号标识，返回同一目标仍有独立的阅读边界。 */
  seq: number;
  activityId: string;
  name: string;
  status: string;
  summary?: string;
  settled?: boolean;
  startedAt: number;
  endedAt?: number;
}
type ActivitySection = {
  kind: 'activity';
  seq: number;
  turnId: string;
  items: ActivityItem[];
  activity?: ActivityStage;
};
export type TranscriptSection = TimelineItem | ActivitySection;

type ActivityCommit = {
  kind: 'activity-commit';
  seq: number;
  turnId: string;
  at: number;
  declaration: TaskActivity;
};

/** 普通操作仍按创建序号阅读，只有成功的阶段控制调用移到结果提交处。 */
function withActivityCommits(items: readonly TimelineItem[]): (TimelineItem | ActivityCommit)[] {
  return items
    .map((item): TimelineItem | ActivityCommit => {
      if (item.kind !== 'effect') return item;
      const { end, endSeq } = item.entry;
      if (end?.type !== 'effect.completed' || endSeq === undefined) return item;
      const declaration = declaredActivity(item.entry);
      if (!declaration) return item;
      return {
        kind: 'activity-commit',
        seq: endSeq,
        turnId: item.turnId,
        at: end.data.finishedAt,
        declaration,
      };
    })
    .sort((a, b) => a.seq - b.seq);
}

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
  type ActiveActivity = {
    fragments: ActivitySection[];
    startedAt?: number;
    activity?: ActivityStage;
  };
  const activeByTurn = new Map<string, ActiveActivity>();

  function appendFragment(seq: number, turnId: string, current: ActiveActivity) {
    const fragment: ActivitySection = {
      kind: 'activity',
      seq,
      turnId,
      items: [],
      activity: current.activity,
    };
    sections.push(fragment);
    current.fragments.push(fragment);
    return fragment;
  }

  for (const item of compact ? withActivityCommits(items) : items) {
    if (item.kind === 'activity-commit') {
      const { seq, turnId, at, declaration } = item;
      const current = activeByTurn.get(turnId);
      const activity = current?.activity;
      if (activity && !declaration.isNew && activity.activityId === declaration.activityId) {
        // 阅读边界两侧共享本次活动的最终状态与摘要，归档时不会读到更新前的副本。
        activity.name = declaration.name;
        activity.status = declaration.status;
        if (declaration.summary !== undefined) activity.summary = declaration.summary;
        continue;
      }

      if (activity) {
        activity.settled = true;
        activity.endedAt = at;
      }
      const next: ActivityStage = {
        seq,
        activityId: declaration.activityId,
        name: declaration.name,
        status: declaration.status,
        summary: declaration.summary,
        startedAt: activity ? at : (current?.startedAt ?? at),
      };
      if (current && !activity) {
        // 首次声明接管默认活动，包括已被输入或表单隔开的片段，所有片段继续留在原位。
        current.activity = next;
        for (const fragment of current.fragments) fragment.activity = next;
      } else {
        const opened: ActiveActivity = { activity: next, fragments: [] };
        activeByTurn.set(turnId, opened);
        appendFragment(seq, turnId, opened);
      }
      continue;
    }

    // 纯进度更新只推进计划进度，不进入过程列表也不触发活动分段。
    if (item.kind === 'effect' && plans.get(item.entry.effectId)?.kind === 'progress') continue;

    if (item.kind === 'effect' && isActivityDeclaration(item.entry)) {
      const entry = item.entry;
      // 结果待对账时保留操作入口，避免把阶段控制调用的恢复流程吞掉。
      if (
        !compact ||
        (item.turnId === pending?.turnId && entry.effectId === pending.effectId) ||
        (entry.end?.type === 'effect.unknown' && !entry.abandonedReason)
      ) {
        sections.push(item);
      }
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
    let current = activeByTurn.get(item.turnId);
    if (!current) {
      current = { fragments: [] };
      activeByTurn.set(item.turnId, current);
    }
    if (item.kind === 'effect') current.startedAt ??= item.entry.startedAt ?? item.entry.createdAt;
    const last = current.fragments.at(-1);
    const fragment =
      last && last === sections.at(-1) ? last : appendFragment(item.seq, item.turnId, current);
    fragment.items.push(item);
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

export type ReadingSegment = {
  kind: 'prose' | 'tools';
  entries: EffectEntry[];
};

/** 按发生顺序切成公开说明和连续工具。声明、复核候选、未完成推理不进入片段。 */
export function readingSegments(
  items: readonly ActivityItem[],
  options?: { omitEffectIds?: ReadonlySet<string> },
): ReadingSegment[] {
  const omit = options?.omitEffectIds;
  const segments: ReadingSegment[] = [];
  const push = (kind: ReadingSegment['kind'], entry: EffectEntry) => {
    const last = segments.at(-1);
    if (last?.kind === kind) last.entries.push(entry);
    else segments.push({ kind, entries: [entry] });
  };
  for (const item of items) {
    if (item.kind !== 'effect') continue;
    const entry = item.entry;
    if (omit?.has(entry.effectId)) continue;
    if (isActivityDeclaration(entry) || isPlanDeclaration(entry)) continue;
    if (entry.effectType === 'INFER') {
      if (entry.reviewCandidate || !publicProgress(entry)) continue;
      push('prose', entry);
      continue;
    }
    push('tools', entry);
  }
  return segments;
}
