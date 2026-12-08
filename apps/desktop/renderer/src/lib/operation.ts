import { capabilityLabel } from './capability';
/** 能力结果到展示模型的纯投影；未知能力保留通用请求与结果。 */
import type { IconName } from '@archer/ui';
import type { JsonObject } from '@archer/contracts';
import type { EffectEntry } from './conversation';

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function resultMetadata(entry: EffectEntry): JsonObject {
  const end = entry.end;
  if (end?.type === 'effect.completed' && end.data.effectType === 'CALL')
    return record(record(end.data.result.value).metadata) as JsonObject;
  return {};
}
export interface CommandView {
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}
export function commandResult(entry: EffectEntry): CommandView | null {
  const data = record(resultMetadata(entry).command);
  if (
    typeof data.command !== 'string' ||
    typeof data.cwd !== 'string' ||
    typeof data.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    !Number.isInteger(data.exitCode)
  )
    return null;
  return data as unknown as CommandView;
}
export interface FileChangeView {
  path: string;
  before?: string | null;
  after: string;
  revisionBefore?: string | null;
}
export function fileChange(entry: EffectEntry): FileChangeView | null {
  const data = record(resultMetadata(entry).fileChange);
  if (
    typeof data.path !== 'string' ||
    typeof data.after !== 'string' ||
    (data.before !== undefined && data.before !== null && typeof data.before !== 'string')
  )
    return null;
  if (
    data.revisionBefore !== undefined &&
    data.revisionBefore !== null &&
    typeof data.revisionBefore !== 'string'
  )
    return null;
  return data as unknown as FileChangeView;
}
export function operationState(entry: EffectEntry): {
  label: string;
  tone: 'running' | 'ok' | 'error' | 'warning' | 'idle';
  detail?: string;
} {
  const end = entry.end;
  if (entry.abandonedReason)
    return {
      label: '已放弃追踪',
      tone: 'warning',
      detail: `${entry.abandonedReason} · 原操作结果仍未知`,
    };
  if (end?.type === 'effect.unknown')
    return {
      label: '结果未知',
      tone: 'warning',
      detail: '尚未确认外部操作是否生效，需要人工对账。',
    };
  if (end?.type === 'effect.failed')
    return { label: '执行失败', tone: 'error', detail: end.data.error.message };
  if (end?.type === 'effect.cancelled')
    return { label: '已取消', tone: 'warning', detail: end.data.reason };
  if (end?.type === 'effect.completed') {
    const command = commandResult(entry);
    if (command && command.exitCode !== 0)
      return { label: '命令失败', tone: 'error', detail: `退出码 ${command.exitCode}` };
    if (end.data.effectType === 'CALL' && end.data.result.isError)
      return { label: '操作未成功', tone: 'error' };
    if (end.data.effectType === 'CALL_BATCH') {
      const failed = end.data.result.results.filter(
        (item) => item.status === 'failed' || (item.status === 'completed' && item.result.isError),
      ).length;
      if (failed > 0)
        return { label: `部分失败（${failed}/${end.data.result.results.length}）`, tone: 'error' };
    }
    return { label: '已完成', tone: 'ok' };
  }
  if (entry.suspendedReason)
    return {
      label:
        entry.effect?.type === 'CALL' && entry.effect.interaction !== 'human'
          ? '等待审批'
          : '等待回答',
      tone: 'warning',
      detail: entry.suspendedReason,
    };
  return entry.started ? { label: '进行中', tone: 'running' } : { label: '等待执行', tone: 'idle' };
}
export function operationSummary(entry: EffectEntry): {
  title: string;
  target: string;
  detail?: string;
} {
  const effect = entry.effect;
  if (!effect) return { title: entry.effectType ?? '操作', target: '' };
  if (effect.type === 'CALL_BATCH') {
    const labels = effect.calls.slice(0, 3).map((item) => {
      const itemPayload = record(item.input);
      return (
        string(itemPayload.path) ??
        string(itemPayload.pattern) ??
        string(itemPayload.task) ??
        capabilityLabel(item.target)
      );
    });
    const suffix = effect.calls.length > 3 ? ` 等 ${effect.calls.length} 项` : '';
    return {
      title: '批量读取',
      target: `${labels.join('、')}${suffix}`,
      detail: `共 ${effect.calls.length} 项`,
    };
  }
  if (effect.type !== 'CALL') return { title: effect.type, target: '' };
  const payload = record(effect.input);
  const metadata = resultMetadata(entry);
  const command = commandResult(entry);
  if (command) return { title: '执行命令', target: command.command, detail: command.cwd };
  // 命令载荷本身只表明执行意图，不据此宣称成功或推测能力权限。
  if (typeof payload.command === 'string')
    return { title: '执行命令', target: payload.command, detail: string(payload.cwd) };
  const name = effect.target.capabilityId;
  if (name === 'delegate') {
    const tasksRaw = Array.isArray(payload.tasks) ? payload.tasks : [];
    const firstTask = tasksRaw.length > 0 ? string(record(tasksRaw[0]).task) : undefined;
    const task =
      tasksRaw.length > 1
        ? `${tasksRaw.length} 个并发子任务`
        : (firstTask ?? string(payload.task) ?? capabilityLabel(effect.target));
    const completedValue =
      entry.end?.type === 'effect.completed' && entry.end.data.effectType === 'CALL'
        ? record(entry.end.data.result.value)
        : {};
    const results = Array.isArray(completedValue.results) ? completedValue.results : [];
    if (results.length > 0) {
      const okCount = results.filter((item) => record(item).status === 'completed').length;
      const failCount = results.length - okCount;
      const details: string[] = [];
      if (okCount > 0) details.push(`${okCount} 个已完成`);
      if (failCount > 0) details.push(`${failCount} 个未完成或失败`);
      return {
        title: '子 Agent 任务',
        target: task,
        ...(details.length ? { detail: details.join(' · ') } : {}),
      };
    }
    // 兼容旧日志单任务统计投影
    const failedDetails =
      entry.end?.type === 'effect.failed' ? record(entry.end.data.error.details) : {};
    const result = entry.end?.type === 'effect.failed' ? failedDetails : completedValue;
    const childId = string(result.agentId);
    const stats = record(result.stats);
    const usage = record(stats.usage);
    const details: string[] = [];
    if (childId) details.push(`子会话 ${childId}`);
    if (typeof stats.status === 'string') {
      const labels: Record<string, string> = {
        completed: '已完成',
        failed: '已失败',
        cancelled: '已取消',
        incomplete: '结束未确认',
      };
      details.push(labels[stats.status] ?? stats.status);
    }
    if (typeof stats.durationMs === 'number') details.push(durationText(stats.durationMs));
    if (typeof stats.inferenceSteps === 'number') details.push(`${stats.inferenceSteps} 次推理`);
    if (typeof stats.toolCalls === 'number') details.push(`${stats.toolCalls} 次工具调用`);
    if (
      typeof usage.reportedRequests === 'number' &&
      usage.reportedRequests > 0 &&
      typeof usage.promptTokens === 'number' &&
      typeof usage.completionTokens === 'number'
    ) {
      details.push(`已报告 Token ${usage.promptTokens + usage.completionTokens}`);
    }
    if (typeof usage.unknownRequests === 'number' && usage.unknownRequests > 0)
      details.push(`${usage.unknownRequests} 次用量未知`);
    if (typeof stats.stopReason === 'string') {
      const reasons: Record<string, string> = {
        done: '任务结束',
        respond: '已答复',
        cancelled: '已取消',
        unconfirmed: '尚未确认',
      };
      details.push(`结束原因：${reasons[stats.stopReason] ?? stats.stopReason}`);
    }
    return {
      title: '子 Agent 任务',
      target: task,
      ...(details.length ? { detail: details.join(' · ') } : {}),
    };
  }
  const path = string(payload.path) ?? capabilityLabel(effect.target);
  if (name === 'read') {
    const read = record(metadata.read);
    return {
      title: '读取文件',
      target: path,
      detail:
        typeof read.startLine === 'number' && typeof read.endLine === 'number'
          ? `${read.startLine}–${read.endLine} 行 · 共 ${read.totalLines} 行`
          : typeof payload.offset === 'number'
            ? `从第 ${payload.offset} 行读取`
            : undefined,
    };
  }
  if (name === 'grep' || name === 'glob') {
    const search = record(metadata.search);
    return {
      title: name === 'grep' ? '搜索内容' : '查找文件',
      target: string(payload.pattern) ?? path,
      detail:
        typeof search.count === 'number'
          ? `${search.count} 项结果${search.truncated ? ' · 已截断' : ''} · ${path}`
          : path,
    };
  }
  if (name === 'list') return { title: '浏览目录', target: path };
  if (name === 'write' || name === 'edit')
    return { title: name === 'write' ? '写入文件' : '编辑文件', target: path };
  return { title: '调用能力', target: capabilityLabel(effect.target) };
}

/** 工具活动分类只用于折叠行摘要，不改变单次调用的事实或状态。 */
export type OperationCategory = 'read' | 'write' | 'command' | 'other';
export function operationCategory(entry: EffectEntry): OperationCategory {
  if (entry.effect?.type === 'CALL_BATCH' || entry.effectType === 'CALL_BATCH') return 'read';
  const title = operationSummary(entry).title;
  if (['读取文件', '搜索内容', '查找文件', '浏览目录'].includes(title)) return 'read';
  if (['写入文件', '编辑文件'].includes(title)) return 'write';
  if (title === '执行命令') return 'command';
  return 'other';
}

export function durationText(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.floor((ms % 60_000) / 1000)} 秒`;
}

/** 剥除常见的 `cd <dir> &&` 与前导环境变量赋值（如 `JAVA_HOME=... `），让紧凑单行优先露出核心命令。 */
function compactCommandPreview(command: string): string {
  const withoutCd = command.replace(/^\s*cd\s+(?:"[^"]+"|'[^']+'|[^\s&;]+)\s*&&\s*/, '').trim();
  const withoutEnv = withoutCd
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
    .trim();
  return withoutEnv || withoutCd || command;
}

/** 保留末级父目录以区分同名文件（如 `ddd-interfaces/pom.xml`），无父目录时返回文件名本身。 */
export function compactPathLabel(primary: string, directory?: string): string {
  if (!directory || directory === '/' || directory === '.') return primary;
  const segments = directory.split(/[\\/]/).filter(Boolean);
  const parent = segments.at(-1);
  return parent ? `${parent}/${primary}` : primary;
}

export type OperationTraceMeta =
  | { kind: 'range'; text: string }
  | { kind: 'diff'; added: number; removed: number };

/** 计算行级增删行数（超出阈值时降级为净行数差，避免大文件阻塞渲染）。 */
function countLineDiff(before: string, after: string): { added: number; removed: number } {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length * b.length > 250_000) {
    return b.length >= a.length
      ? { added: b.length - a.length, removed: 0 }
      : { added: 0, removed: a.length - b.length };
  }
  const dp = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j]!, dp[j - 1]!);
      prev = temp;
    }
  }
  const common = dp[b.length]!;
  return { added: b.length - common, removed: a.length - common };
}

/** 提取适合挂在紧凑 Trace 行尾的只读定位信息（读取行号、编辑增删行数）。 */
export function operationTraceMeta(entry: EffectEntry): OperationTraceMeta | null {
  const change = fileChange(entry);
  if (change) {
    if (change.before === undefined || change.before === null) {
      return { kind: 'diff', added: change.after.split('\n').length, removed: 0 };
    }
    const { added, removed } = countLineDiff(change.before, change.after);
    return { kind: 'diff', added, removed };
  }
  const read = record(resultMetadata(entry).read);
  if (typeof read.startLine === 'number' && typeof read.endLine === 'number') {
    return { kind: 'range', text: `#L${read.startLine}-${read.endLine}` };
  }
  return null;
}

/** 展示层将并发只读批次拆分为独立单条调用，使每个文件或搜索操作可单独浏览与点开。 */
export function expandBatchEntry(entry: EffectEntry): EffectEntry[] {
  if (entry.effect?.type !== 'CALL_BATCH') return [entry];
  const calls = entry.effect.calls;
  const end = entry.end;
  const batchResults =
    end?.type === 'effect.completed' && end.data.effectType === 'CALL_BATCH'
      ? end.data.result.results
      : undefined;
  return calls.map((call, index) => {
    const childId = `${entry.effectId}:${index}`;
    let childEnd: EffectEntry['end'] = undefined;
    if (batchResults && end?.type === 'effect.completed') {
      const item = batchResults[index];
      const finishedAt = end.data.finishedAt;
      const durationMs = end.data.durationMs ?? 0;
      if (item?.status === 'completed') {
        childEnd = {
          type: 'effect.completed',
          data: {
            effectId: childId,
            effectType: 'CALL',
            result: item.result,
            finishedAt,
            durationMs,
          },
        };
      } else if (item?.status === 'failed') {
        childEnd = {
          type: 'effect.failed',
          data: {
            effectId: childId,
            effectType: 'CALL',
            error: item.error,
            finishedAt,
            durationMs,
          },
        };
      }
    } else if (end && end.type !== 'effect.completed') {
      childEnd = end;
    }
    return {
      ...entry,
      effectId: childId,
      effectType: 'CALL',
      effect: {
        type: 'CALL',
        target: call.target,
        input: call.input,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      },
      end: childEnd,
    };
  });
}

/** 文件名优先只用于阅读；目录与完整原目标不改写，搜索表达式和命令不能被当作路径拆分。 */
export function operationDisplay(entry: EffectEntry) {
  const summary = operationSummary(entry);
  const icons = {
    浏览目录: 'folder',
    搜索内容: 'search',
    查找文件: 'search',
    批量读取: 'search',
    '子 Agent 任务': 'spark',
    执行命令: 'terminal',
    编辑文件: 'pencil',
    写入文件: 'pencil',
  } as const;
  const icon: IconName =
    entry.effectType === 'INFER' ? 'spark' : (icons[summary.title as keyof typeof icons] ?? 'file');
  if (entry.effect?.type === 'CALL_BATCH') {
    const names = entry.effect.calls.slice(0, 2).map((item) => {
      const itemPayload = record(item.input);
      const raw =
        string(itemPayload.path) ??
        string(itemPayload.pattern) ??
        string(itemPayload.task) ??
        capabilityLabel(item.target);
      return raw.split(/[\\/]/).pop() || raw;
    });
    const suffix = entry.effect.calls.length > 2 ? ` 等 ${entry.effect.calls.length} 项` : '';
    return { ...summary, icon, primary: `${names.join('、')}${suffix}`, directory: undefined };
  }
  if (summary.title === '执行命令') {
    return {
      ...summary,
      icon,
      primary: compactCommandPreview(summary.target),
      directory: undefined,
    };
  }
  if (!['读取文件', '写入文件', '编辑文件', '浏览目录'].includes(summary.title)) {
    return { ...summary, icon, primary: summary.target, directory: undefined };
  }
  const parts = summary.target.split(/[\\/]/);
  const filename = parts.pop();
  return {
    ...summary,
    icon,
    primary: filename || summary.target,
    directory: filename && parts.length ? parts.join('/') || '/' : undefined,
  };
}
