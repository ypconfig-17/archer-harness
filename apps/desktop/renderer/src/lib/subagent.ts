/**
 * 子 Agent 前端展示与关联的纯投影辅助函数。
 *
 * 支持单次 subagent_delegate 批量提交多个 tasks（按 `${effectId}:${index}` 精确关联），
 * 同时兼容旧日志单任务（`effectId`）格式；只读取已提交事实与 AgentSummary 快照，不虚构进度。
 */
import type { AgentSummary, Snapshot } from '@archer/contracts';
import type { EffectEntry, TimelineEvent } from './conversation';
import { buildItems } from './conversation';
import { operationDisplay, operationState, record } from './operation';

export interface DelegateTaskItem {
  readonly index: number;
  readonly requestId: string;
  readonly title?: string;
  readonly task: string;
}

export interface DelegateResultView {
  agentId?: string;
  turnId?: string;
  status?: string;
  output?: string;
  error?: string;
  stats?: {
    status?: string;
    durationMs?: number;
    inferenceSteps?: number;
    toolCalls?: number;
    stopReason?: string;
    usage?: {
      reportedRequests?: number;
      unknownRequests?: number;
      promptTokens?: number;
      completionTokens?: number;
    };
  };
}

export function isDelegateEntry(entry: EffectEntry): boolean {
  return entry.effect?.type === 'CALL' && entry.effect.target.capabilityId === 'delegate';
}

/** 从 delegate Effect 中提取全部子任务项及对应的确定性 requestId。 */
export function delegateTasks(entry: EffectEntry): DelegateTaskItem[] {
  if (entry.effect?.type !== 'CALL') return [];
  const payload = record(entry.effect.input);
  if (Array.isArray(payload.tasks) && payload.tasks.length > 0) {
    return payload.tasks.map((item, index) => {
      const candidate = record(item);
      const title = typeof candidate.title === 'string' ? candidate.title.trim() : '';
      return {
        index,
        requestId: `${entry.effectId}:${index}`,
        ...(title ? { title } : {}),
        task: typeof candidate.task === 'string' ? candidate.task.trim() : '',
      };
    });
  }
  const legacyTask = typeof payload.task === 'string' ? payload.task.trim() : '';
  return [{ index: 0, requestId: entry.effectId, task: legacyTask }];
}

/** 未创建任何子 Agent 即被参数校验或前置准入拒绝的 delegate 调用，不计入实际子 Agent 数量。 */
export function isPreCreationDelegateFailure(entry: EffectEntry): boolean {
  if (!isDelegateEntry(entry) || entry.end?.type !== 'effect.failed') return false;
  return !delegateResult(entry, 0).agentId;
}

/** 将原始参数校验或派发失败异常转换为面向用户的简明提示。 */
export function formatDelegateErrorSummary(entry: EffectEntry): string {
  if (entry.end?.type !== 'effect.failed') return '委托失败';
  const msg = entry.end.data.error.message;
  if (
    msg.includes('tasks') &&
    (msg.includes('invalid_type') || msg.includes('unrecognized_keys'))
  ) {
    return '委托参数不符合批量 tasks 格式（疑似使用了旧版 task 参数）';
  }
  return msg.split('\n')[0]?.slice(0, 80) || '委托失败';
}

function parseStats(statsRaw: Record<string, unknown>): DelegateResultView['stats'] {
  if (Object.keys(statsRaw).length === 0) return undefined;
  const usageRaw = record(statsRaw.usage);
  return {
    ...(typeof statsRaw.status === 'string' ? { status: statsRaw.status } : {}),
    ...(typeof statsRaw.durationMs === 'number' ? { durationMs: statsRaw.durationMs } : {}),
    ...(typeof statsRaw.inferenceSteps === 'number'
      ? { inferenceSteps: statsRaw.inferenceSteps }
      : {}),
    ...(typeof statsRaw.toolCalls === 'number' ? { toolCalls: statsRaw.toolCalls } : {}),
    ...(typeof statsRaw.stopReason === 'string' ? { stopReason: statsRaw.stopReason } : {}),
    ...(Object.keys(usageRaw).length > 0
      ? {
          usage: {
            ...(typeof usageRaw.reportedRequests === 'number'
              ? { reportedRequests: usageRaw.reportedRequests }
              : {}),
            ...(typeof usageRaw.unknownRequests === 'number'
              ? { unknownRequests: usageRaw.unknownRequests }
              : {}),
            ...(typeof usageRaw.promptTokens === 'number'
              ? { promptTokens: usageRaw.promptTokens }
              : {}),
            ...(typeof usageRaw.completionTokens === 'number'
              ? { completionTokens: usageRaw.completionTokens }
              : {}),
          },
        }
      : {}),
  };
}

/** 提取指定任务 index 的终态结果；兼容批量 results 数组与旧日志单任务结构。 */
export function delegateResult(entry: EffectEntry, index = 0): DelegateResultView {
  const end = entry.end;
  const raw =
    end?.type === 'effect.completed' && end.data.effectType === 'CALL'
      ? record(end.data.result.value)
      : end?.type === 'effect.failed'
        ? record(end.data.error.details)
        : {};

  if (Array.isArray(raw.results)) {
    const matched = raw.results.find((item) => record(item).index === index) ?? raw.results[index];
    const item = record(matched);
    const stats = parseStats(record(item.stats));
    return {
      ...(typeof item.agentId === 'string' ? { agentId: item.agentId } : {}),
      ...(typeof item.turnId === 'string' ? { turnId: item.turnId } : {}),
      ...(typeof item.status === 'string' ? { status: item.status } : {}),
      ...(typeof item.output === 'string' ? { output: item.output } : {}),
      ...(typeof item.error === 'string' ? { error: item.error } : {}),
      ...(stats ? { stats } : {}),
    };
  }

  const stats = parseStats(record(raw.stats));
  return {
    ...(typeof raw.agentId === 'string' ? { agentId: raw.agentId } : {}),
    ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
    ...(typeof stats?.status === 'string' ? { status: stats.status } : {}),
    ...(typeof raw.output === 'string' ? { output: raw.output } : {}),
    ...(stats ? { stats } : {}),
  };
}

/**
 * 提取简短可读的任务摘要，不额外发起 LLM 请求。
 * 去除常见角色前缀与 Markdown 列表符号，仅保留首个核心任务短句。
 */
export function subagentTaskSummary(task: string, maxLength = 36): string {
  const normalized = task
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.|#+)\s+/, '').trim())
    .find((line) => line.length > 0);
  if (!normalized) return '子任务';

  let candidate = normalized;
  const personaPrefix =
    /^(?:你是[^。！？.!?\n]{1,30}[。！？.!?]\s*|[Yy]ou are [^.!?\n]{1,50}[.!?]\s*)/;
  const stripped = candidate.replace(personaPrefix, '').trim();
  if (stripped.length > 0) candidate = stripped;

  const firstClause = candidate.split(/[。！？\n]/)[0]?.trim() || candidate;
  if (firstClause.length <= maxLength) return firstClause;
  return `${firstClause.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/** 结合子事件流与父调用事实投影当前子任务的真实状态、耗时与活动摘要。 */
export function subagentLiveStatus(
  entry: EffectEntry,
  childEvents: readonly TimelineEvent[],
  summary?: Snapshot<AgentSummary>,
  index = 0,
): {
  tone: 'running' | 'ok' | 'error' | 'warning' | 'idle';
  label: string;
  activity?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  running: boolean;
} {
  const parentState = operationState(entry);
  const result = delegateResult(entry, index);
  const finishedAt =
    entry.end && 'finishedAt' in entry.end.data ? entry.end.data.finishedAt : undefined;
  const parentDuration =
    entry.end && 'durationMs' in entry.end.data ? entry.end.data.durationMs : undefined;

  let turnStartedAt: number | undefined;
  let turnEndedAt: number | undefined;
  let terminalStatus: string | undefined;
  let latestTurnStatus: string | undefined;

  for (const event of childEvents) {
    if (event.fact.scope !== 'turn') continue;
    const fact = event.fact.event;
    if (fact.type === 'turn.created' && turnStartedAt === undefined) {
      turnStartedAt = fact.data.createdAt;
    } else if (fact.type === 'turn.status') {
      latestTurnStatus = fact.data.status;
    } else if (fact.type === 'turn.completed') {
      terminalStatus = 'completed';
      turnEndedAt = fact.data.completedAt;
    } else if (fact.type === 'turn.failed') {
      terminalStatus = 'failed';
      turnEndedAt = fact.data.completedAt;
    } else if (fact.type === 'turn.cancelled') {
      terminalStatus = 'cancelled';
      turnEndedAt = fact.data.completedAt;
    }
  }

  const startedAt = turnStartedAt ?? entry.startedAt ?? entry.createdAt;
  const endedAt = turnEndedAt ?? finishedAt;
  const durationMs =
    result.stats?.durationMs ??
    (turnEndedAt !== undefined && turnStartedAt !== undefined
      ? turnEndedAt - turnStartedAt
      : undefined) ??
    parentDuration;

  // 若父调用本身失败/取消/未知，优先保证不伪造成功或继续运行。
  if (entry.end && entry.end.type !== 'effect.completed') {
    return {
      tone: parentState.tone,
      label: parentState.label,
      startedAt,
      endedAt,
      durationMs,
      running: false,
    };
  }

  // 若子任务已有真实终态（来自子事件或批量结果），直接按各自独立终态展示。
  const settledStatus = terminalStatus ?? result.status;
  if (settledStatus === 'completed') {
    return { tone: 'ok', label: '已完成', startedAt, endedAt, durationMs, running: false };
  }
  if (settledStatus === 'failed') {
    return { tone: 'error', label: '执行失败', startedAt, endedAt, durationMs, running: false };
  }
  if (settledStatus === 'cancelled') {
    return { tone: 'warning', label: '已取消', startedAt, endedAt, durationMs, running: false };
  }
  if (settledStatus === 'unknown' || settledStatus === 'incomplete') {
    return { tone: 'warning', label: '结果未知', startedAt, endedAt, durationMs, running: false };
  }

  // 仍在运行中：区分「尚未创建/关联」、「等待人工确认」与「工作中 + 当前工具」。
  if (!summary && childEvents.length === 0) {
    return {
      tone: 'idle',
      label: '等待执行',
      startedAt: entry.startedAt,
      running: true,
    };
  }

  const items = buildItems(childEvents);
  const lastEffect = [...items].reverse().find((item) => item.kind === 'effect')?.entry;

  let activity: string | undefined;
  if (latestTurnStatus === 'waiting') {
    activity = '等待人工确认';
  } else if (latestTurnStatus === 'cancelling') {
    activity = '正在取消';
  } else if (lastEffect && !lastEffect.end) {
    if (lastEffect.effectType === 'INFER') {
      activity = '正在分析与推理';
    } else {
      const display = operationDisplay(lastEffect);
      activity = display.primary ? `${display.title} ${display.primary}` : display.title;
    }
  } else if (lastEffect?.end) {
    const display = operationDisplay(lastEffect);
    activity = display.primary ? `${display.title} ${display.primary}` : display.title;
  }

  return {
    tone: latestTurnStatus === 'waiting' ? 'warning' : 'running',
    label: latestTurnStatus === 'waiting' ? '等待确认' : '工作中',
    ...(activity ? { activity } : {}),
    startedAt,
    running: true,
  };
}
