/**
 * 子 Agent 紧凑任务列表。
 *
 * 复用 Trace / TraceCollapsible / ElapsedTime 与主 Agent 的 EventTimeline（compact），
 * 区分真实子 Agent 任务与未创建 Agent 的参数校验/派发失败；
 * 采用「状态图标 + 高对比标题 + 右对齐耗时 + 次级活动行」的两行轻量布局，默认全部折叠。
 */
import { useState, type ReactNode } from 'react';
import {
  Icon,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@archer/ui';
import type { EffectEntry, TimelineEvent } from '../../lib/conversation';
import type { SubagentLink } from '../../hooks/use-subagents';
import {
  delegateResult,
  delegateTasks,
  formatDelegateErrorSummary,
  isPreCreationDelegateFailure,
  subagentLiveStatus,
  subagentTaskSummary,
  type DelegateTaskItem,
} from '../../lib/subagent';
import { durationText, operationState } from '../../lib/operation';
import { ElapsedTime } from './ElapsedTime';
import { OutputBlock } from './ToolOutput';

function traceStatus(
  tone: 'running' | 'ok' | 'error' | 'warning' | 'idle',
): 'running' | 'error' | 'warning' | undefined {
  if (tone === 'running') return 'running';
  if (tone === 'error') return 'error';
  if (tone === 'warning') return 'warning';
  return undefined;
}

function traceTone(tone: 'running' | 'ok' | 'error' | 'warning' | 'idle') {
  if (tone === 'error') return 'error' as const;
  if (tone === 'warning') return 'warning' as const;
  return undefined;
}

function SubagentDuration({
  startedAt,
  endedAt,
  durationMs,
}: {
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}) {
  if (durationMs !== undefined) return <span>{durationText(durationMs)}</span>;
  if (startedAt === undefined) return null;
  if (endedAt !== undefined) return <span>{durationText(endedAt - startedAt)}</span>;
  return <ElapsedTime startedAt={startedAt} running />;
}

function SubagentRow({
  entry,
  task,
  link,
  renderChildTimeline,
}: {
  entry: EffectEntry;
  task: DelegateTaskItem;
  link?: SubagentLink;
  renderChildTimeline(params: {
    events: readonly TimelineEvent[];
    active: boolean;
    agentId?: string;
  }): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const prompt = task.task;
  const title = task.title || subagentTaskSummary(prompt, 28);
  const childEvents = link?.events ?? [];
  const status = subagentLiveStatus(entry, childEvents, link?.summary, task.index);
  const result = delegateResult(entry, task.index);
  const stats = result.stats;
  const usage = stats?.usage;
  const parentState = operationState(entry);

  const detailParts: string[] = [];
  if (link?.childId) detailParts.push(`会话 ${link.childId}`);
  if (typeof stats?.inferenceSteps === 'number') detailParts.push(`${stats.inferenceSteps} 次推理`);
  if (typeof stats?.toolCalls === 'number') detailParts.push(`${stats.toolCalls} 次工具调用`);
  if (
    typeof usage?.reportedRequests === 'number' &&
    usage.reportedRequests > 0 &&
    typeof usage.promptTokens === 'number' &&
    typeof usage.completionTokens === 'number'
  ) {
    detailParts.push(`Token ${usage.promptTokens + usage.completionTokens}`);
  }
  if (typeof usage?.unknownRequests === 'number' && usage.unknownRequests > 0) {
    detailParts.push(`${usage.unknownRequests} 次用量未知`);
  }

  const descriptionText = status.activity ?? status.label;
  const hasDuration =
    status.durationMs !== undefined ||
    (status.startedAt !== undefined && (status.endedAt !== undefined || status.running));

  return (
    <Trace density="compact" className="subagent-task-row">
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger className="subagent-task-trigger">
          <TraceLine status={traceStatus(status.tone)} className="subagent-task-line">
            <TraceIcon className="subagent-task-icon" data-tone={status.tone}>
              <Icon name="robot" size="sm" />
            </TraceIcon>
            <div className="subagent-task-main">
              <div className="subagent-task-head">
                <TraceTitle className="subagent-task-title">{title}</TraceTitle>
                {hasDuration && (
                  <span className="subagent-task-duration">
                    <SubagentDuration
                      startedAt={status.startedAt}
                      endedAt={status.endedAt}
                      durationMs={status.durationMs}
                    />
                  </span>
                )}
              </div>
              <TraceDescription
                className="subagent-task-activity"
                data-tone={traceTone(status.tone)}
              >
                {descriptionText}
              </TraceDescription>
            </div>
          </TraceLine>
        </TraceCollapsibleTrigger>
        {open && (
          <TraceCollapsibleContent className="subagent-task-content">
            {prompt && prompt !== title && <p className="subagent-task-prompt">{prompt}</p>}
            {detailParts.length > 0 && (
              <p className="execution-muted subagent-task-meta">{detailParts.join(' · ')}</p>
            )}
            {childEvents.length > 0 ? (
              <div className="subagent-task-timeline">
                {renderChildTimeline({
                  events: childEvents,
                  active: status.running,
                  agentId: link?.childId,
                })}
              </div>
            ) : result.output ? (
              <OutputBlock text={result.output} title={title} />
            ) : (
              <p className="execution-muted">
                {result.error ??
                  parentState.detail ??
                  (link?.childId ? '正在加载子 Agent 执行记录…' : '等待子 Agent 创建并开始执行…')}
              </p>
            )}
          </TraceCollapsibleContent>
        )}
      </TraceCollapsible>
    </Trace>
  );
}

/** 未创建 Agent 的参数校验/派发失败折叠摘要，默认折叠且不计入真实子 Agent 数量。 */
function RejectedDispatchesRow({ entries }: { entries: readonly EffectEntry[] }) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const label =
    entries.length === 1
      ? formatDelegateErrorSummary(entries[0]!)
      : `${entries.length} 次委托参数校验失败`;
  return (
    <Trace density="compact" className="subagent-task-row">
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger className="subagent-task-trigger">
          <TraceLine status="warning" className="subagent-task-line">
            <TraceIcon className="subagent-task-icon" data-tone="warning">
              <Icon name="alert" size="sm" />
            </TraceIcon>
            <div className="subagent-task-main">
              <div className="subagent-task-head">
                <TraceTitle className="subagent-task-title">{label}</TraceTitle>
              </div>
              <TraceDescription className="subagent-task-activity" data-tone="warning">
                未创建子 Agent
              </TraceDescription>
            </div>
          </TraceLine>
        </TraceCollapsibleTrigger>
        {open && (
          <TraceCollapsibleContent className="subagent-task-content">
            {entries.map((entry, idx) => (
              <div key={entry.effectId} className="subagent-rejected-detail">
                <p className="execution-muted">
                  #{idx + 1}：{formatDelegateErrorSummary(entry)}
                </p>
                {entry.end?.type === 'effect.failed' && (
                  <pre className="subagent-rejected-raw">{entry.end.data.error.message}</pre>
                )}
              </div>
            ))}
          </TraceCollapsibleContent>
        )}
      </TraceCollapsible>
    </Trace>
  );
}

export function SubagentTaskList({
  entries,
  links,
  renderChildTimeline,
}: {
  entries: readonly EffectEntry[];
  links: ReadonlyMap<string, SubagentLink>;
  renderChildTimeline(params: {
    events: readonly TimelineEvent[];
    active: boolean;
    agentId?: string;
  }): ReactNode;
}) {
  if (entries.length === 0) return null;

  const rejectedEntries = entries.filter(
    (entry) => isPreCreationDelegateFailure(entry) && !links.get(entry.effectId)?.childId,
  );
  const realEntries = entries.filter((entry) => !rejectedEntries.includes(entry));
  const rows = realEntries.flatMap((entry) =>
    delegateTasks(entry).map((task) => ({ entry, task })),
  );

  let runningCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let waitingCount = 0;
  for (const { entry, task } of rows) {
    const link = links.get(task.requestId);
    const st = subagentLiveStatus(entry, link?.events ?? [], link?.summary, task.index);
    if (st.tone === 'ok') completedCount += 1;
    else if (st.tone === 'error') failedCount += 1;
    else if (st.running && st.tone === 'idle') waitingCount += 1;
    else if (st.running) runningCount += 1;
    else failedCount += 1;
  }

  const statParts: string[] = [];
  if (rows.length > 0) {
    if (runningCount > 0) statParts.push(`${runningCount} 个运行中`);
    if (waitingCount > 0) statParts.push(`${waitingCount} 个等待执行`);
    if (completedCount > 0) statParts.push(`${completedCount} 个已完成`);
    if (failedCount > 0) statParts.push(`${failedCount} 个执行失败`);
  }
  if (rejectedEntries.length > 0) {
    statParts.push(`${rejectedEntries.length} 次派发失败`);
  }

  return (
    <div className="subagent-task-list" role="region" aria-label="子 Agent 任务">
      <div className="subagent-task-list-header">
        <Icon name="tree-structure" size="sm" />
        <span className="subagent-task-list-label">子 Agent</span>
        {statParts.length > 0 && (
          <span className="subagent-task-list-count">{statParts.join(' · ')}</span>
        )}
      </div>
      <div className="subagent-task-rows">
        {rows.map(({ entry, task }) => (
          <SubagentRow
            key={task.requestId}
            entry={entry}
            task={task}
            link={links.get(task.requestId)}
            renderChildTimeline={renderChildTimeline}
          />
        ))}
        <RejectedDispatchesRow entries={rejectedEntries} />
      </div>
    </div>
  );
}
