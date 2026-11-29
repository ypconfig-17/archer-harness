import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@archer/ui';
import { ProgressParagraph } from './ProgressParagraph';
import { FinalAnswer } from '../ai-ui/conversation/Content';
import { ActivityGroup } from './ActivityGroup';
import {
  AgentTurn,
  Button,
  Dialog,
  InteractionRecord,
  Message,
  MessageAction,
  MessageActions,
  MessageHeader,
  Plan,
  PlanHistory,
  Reasoning,
  Spinner,
  Tool,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
  TurnSummary,
} from '@archer/ui';
import { taskErrorMessage } from '../../lib/task-error';
import { contextStatus } from '../../lib/context-status';
import { ContextCompactionStatus } from './ContextCompaction';
import { CurrentPlan } from './CurrentPlan';
import { record } from '../../lib/operation';
import type { InferenceProgress, Snapshot } from '@archer/contracts';
/** 正式消息来自已提交事实，生成中的正文使用独立的临时预览。 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ElapsedTime } from './ElapsedTime';
import { useEffectProgress } from '../../store/progress';

import { AppliedChange, OutputBlock, TerminalOutput } from './ToolOutput';
import { InspectChanges, TaskInsights } from './TaskInsights';
import { Icon } from '@archer/ui';
import { Markdown } from '../primitives/Markdown';
import { assistantText } from '../../lib/format';
import { buildItems, type TimelineEvent, type EffectEntry } from '../../lib/conversation';
import {
  commandResult,
  compactPathLabel,
  durationText,
  expandBatchEntry,
  fileChange,
  operationDisplay,
  operationState,
  operationSummary,
  operationTraceMeta,
} from '../../lib/operation';
import { planRecords, taskChanges, type PlanRecord } from '../../lib/task-insights';
import {
  activitySections,
  activityWindow,
  publicProgress,
  readingWindow,
  isHumanInteraction,
  turnPresentations,
  type TranscriptSection,
  type ActivityItem,
  type TurnPresentation,
} from '../../lib/transcript';
import { traceStatus, traceTone } from './trace-status';

const TimelineClock = createContext({
  active: false,
  displayTime: undefined as number | undefined,
});

/** 仅按连续事实的 Turn 身份建立阅读组，不移动队列输入或重排事件。 */
function workspaceGroups(sections: readonly TranscriptSection[]) {
  const groups: { id: string; items: TranscriptSection[] }[] = [];
  for (const item of sections) {
    const id = ('turnId' in item && item.turnId) || `input-${item.seq}`;
    const last = groups.at(-1);
    if (last?.id === id) last.items.push(item);
    else groups.push({ id, items: [item] });
  }
  return groups;
}

/** 只读取已加载 Turn 的开始时间；历史窗口从中间开始时明确不补造时间。 */
function groupStartedAt(items: readonly TranscriptSection[]) {
  for (const item of items) if (item.kind === 'turn-start') return item.at;
  return undefined;
}

/** 组头只使用署名、品牌标记与已加载的开始时间，不重复消息头像或推测内容。 */
function AgentHeader({ startedAt }: { startedAt?: number }) {
  return (
    <MessageHeader
      icon={<span className="archer-mark" aria-hidden="true" />}
      name="Archer"
      time={
        startedAt === undefined
          ? undefined
          : new Date(startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }
    />
  );
}

/** 优先使用显式注入的测试进度；生产环境只按 effectId 订阅叶节点快照。 */
function useInferenceFrame(
  agentId: string | undefined,
  effectId: string | undefined,
  progress?: Record<string, Snapshot<InferenceProgress>>,
): Snapshot<InferenceProgress> | undefined {
  const live = useEffectProgress(progress ? undefined : agentId, effectId);
  return progress ? (effectId ? progress[effectId] : undefined) : live;
}

export function EventTimeline({
  events,
  active,
  agentId,
  progress,
  onInspectChanges,
  cancellingTurnId,
  executionPaused = false,
  pendingInteraction: pendingSnapshot,
  compact = false,
  onInspectActivity,
  onInspectInvocation,
  displayTime,
}: {
  /** 固定预览可显式注入展示时钟，正式页面省略后按本机时间更新。 */
  displayTime?: number;
  onInspectInvocation?(key: string): void;
  compact?: boolean;
  onInspectActivity?(): void;
  pendingInteraction?: { turnId: string; effectId: string; content: ReactNode };
  cancellingTurnId?: string;
  executionPaused?: boolean;
  onInspectChanges?(turnId: string, path?: string): void;
  events: readonly TimelineEvent[];
  active: boolean;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
}) {
  const items = useMemo(() => buildItems(events), [events]);
  const turns = useMemo(() => turnPresentations(items), [items]);
  // 终态事实可能早于面板快照抵达；已经结束的 Turn 不再提供旧审批表单。
  const pendingInteraction =
    pendingSnapshot && turns.get(pendingSnapshot.turnId)?.endedAt === undefined
      ? pendingSnapshot
      : undefined;
  // 在分组前剔除已被当前状态替代的通知，避免空分组继续占据轮次间距。
  const waitingSeq = useMemo(() => {
    const latest = new Map<string, number>();
    for (const event of events) {
      const fact = event.fact;
      if (fact.scope !== 'turn' || fact.event.type !== 'turn.status') continue;
      if (fact.event.data.status === 'waiting') latest.set(fact.turnId, event.seq);
      else latest.delete(fact.turnId);
    }
    return latest;
  }, [events]);
  const visibleItems = useMemo(
    () =>
      items.filter((item) => {
        if (item.kind !== 'notice') return true;
        if (
          item.text.startsWith('等待中') &&
          item.turnId &&
          (pendingInteraction?.turnId === item.turnId ||
            turns.get(item.turnId)?.endedAt !== undefined ||
            (compact && waitingSeq.get(item.turnId) !== item.seq))
        )
          return false;
        if (item.text === 'Agent 已创建' || item.text.startsWith('执行配置已更新')) return false;
        if (item.text === '队列已暂停，恢复后可继续后续任务' || item.text === '队列已恢复')
          return false;
        return !(
          item.text === '已请求停止任务，等待执行确认' &&
          item.turnId &&
          turns.get(item.turnId)?.endedAt !== undefined
        );
      }),
    [items, turns, compact, waitingSeq, pendingInteraction?.turnId],
  );
  const sections = useMemo(
    () => activitySections(visibleItems, pendingInteraction, compact),
    [visibleItems, pendingInteraction, compact],
  );
  // 手动展开的片段在终态到达时仍留在阅读位置；收起后才并入答复下的回执。
  const [openHistories, setOpenHistories] = useState<ReadonlySet<number>>(() => new Set());
  function setHistoryOpen(seq: number, open: boolean) {
    setOpenHistories((previous) => {
      const next = new Set(previous);
      if (open) next.add(seq);
      else next.delete(seq);
      return next;
    });
  }
  const entriesByTurn = useMemo(() => {
    const grouped = new Map<string, EffectEntry[]>();
    for (const item of items) {
      if (item.kind !== 'effect') continue;
      const entries = grouped.get(item.turnId) ?? [];
      entries.push(item.entry);
      grouped.set(item.turnId, entries);
    }
    return grouped;
  }, [items]);
  const plans = useMemo(() => planRecords([...entriesByTurn.values()].flat()), [entriesByTurn]);
  const groups = useMemo(() => workspaceGroups(sections), [sections]);
  // 当前状态锚定到所属 Turn，后续排队输入不会把运行行移到另一条用户消息下面。
  const latestTurn = [...groups].reverse().find((group) => turns.has(group.id));
  const currentGroup =
    latestTurn && turns.get(latestTurn.id)?.endedAt === undefined ? latestTurn : undefined;
  const currentEntries = currentGroup ? (entriesByTurn.get(currentGroup.id) ?? []) : [];
  const pendingLocated =
    pendingInteraction &&
    items.some(
      (item) =>
        item.kind === 'effect' &&
        item.turnId === pendingInteraction.turnId &&
        item.entry.effectId === pendingInteraction.effectId,
    );
  // 时钟配置不含逐秒状态；只有耗时文字订阅时钟，历史树不随秒针更新。
  const clock = useMemo(() => ({ active, displayTime }), [active, displayTime]);
  const [previewImage, setPreviewImage] = useState<{ src: string; alt: string } | null>(null);
  if (!visibleItems.length && !pendingInteraction)
    return (
      <div className="chat-empty">
        <Icon name="spark" size="lg" />
        <h2>{active ? '正在准备任务' : '工作区已就绪'}</h2>
        <p>输入任务，开始这段对话。</p>
      </div>
    );
  return (
    <TimelineClock.Provider value={clock}>
      <InspectChanges.Provider value={onInspectChanges}>
        <Dialog
          open={previewImage !== null}
          onOpenChange={(open) => {
            if (!open) setPreviewImage(null);
          }}
          title={previewImage?.alt ?? '图片预览'}
          size="large"
          actions={
            <Button variant="secondary" onClick={() => setPreviewImage(null)}>
              关闭
            </Button>
          }
        >
          {previewImage && (
            <img src={previewImage.src} alt={previewImage.alt} className="user-image-lightbox" />
          )}
        </Dialog>
        <div className="transcript">
          {groups.map((group, index) => {
            const startedAt = groupStartedAt(group.items);
            const last = group.items.at(-1);
            const hasInlineStatus =
              compact &&
              (last?.kind === 'notice' ||
                (last?.kind === 'effect' && last.entry.end?.type === 'effect.unknown'));
            const status =
              group === currentGroup && active && !pendingInteraction && !hasInlineStatus ? (
                <ExecutionStatus
                  entries={currentEntries}
                  agentId={agentId}
                  progress={progress}
                  cancelling={Boolean(cancellingTurnId)}
                  paused={executionPaused}
                  compact={compact}
                  onInspectInvocation={onInspectInvocation}
                />
              ) : undefined;
            // 停止回执是系统状态；仅包含边界和通知的分组不冒充助手答复。
            const onlyStopped =
              group.items.some(
                (item) => item.kind === 'turn-end' && item.fact.type === 'turn.cancelled',
              ) &&
              group.items.every(
                (item) =>
                  item.kind === 'turn-end' || item.kind === 'turn-start' || item.kind === 'notice',
              );
            const hasAgentWork =
              !onlyStopped &&
              group.items.some((item) => item.kind !== 'user' && item.kind !== 'notice');
            type CompletedBundle = {
              turnId: string;
              firstSeq: number;
              interactions: EffectEntry[];
              planItems: PlanRecord[];
              activityItems: ActivityItem[];
            };
            const completedBundles = new Map<string, CompletedBundle>();
            if (compact) {
              for (const item of group.items) {
                if (!('turnId' in item) || !item.turnId) continue;
                const turn = turns.get(item.turnId);
                if (turn?.endedAt === undefined) continue;
                let bundle = completedBundles.get(item.turnId);
                const ensureBundle = () => {
                  if (!bundle) {
                    bundle = {
                      turnId: item.turnId!,
                      firstSeq: item.seq,
                      interactions: [],
                      planItems: [],
                      activityItems: [],
                    };
                    completedBundles.set(item.turnId!, bundle);
                  }
                  return bundle;
                };
                if (item.kind === 'activity') {
                  ensureBundle().activityItems.push(...item.items);
                  continue;
                }
                if (item.kind === 'effect') {
                  const entry = item.entry;
                  const pending =
                    pendingInteraction?.turnId === item.turnId &&
                    pendingInteraction.effectId === entry.effectId;
                  if (pending || entry.end?.type === 'effect.unknown') continue;
                  const plan = plans.get(entry.effectId);
                  if (plan) {
                    ensureBundle().planItems.push(plan);
                    continue;
                  }
                  if (isHumanInteraction(entry) || entry.humanRequest) {
                    ensureBundle().interactions.push(entry);
                  }
                }
              }
            }
            return (
              <AgentTurn
                className={`workspace-turn-group${onlyStopped ? ' workspace-stop-group' : ''}`}
                aria-label={hasAgentWork ? `工作记录 ${index + 1}` : '用户输入'}
                key={`${group.id}-${group.items[0]?.seq}`}
              >
                {!compact && hasAgentWork && (
                  <div className="workspace-turn-heading">
                    <AgentHeader startedAt={startedAt} />
                  </div>
                )}
                {group.items.map((item) => {
                  if (compact && 'turnId' in item && item.turnId) {
                    const bundle = completedBundles.get(item.turnId);
                    const isBundledItem =
                      bundle &&
                      (item.kind === 'activity' ||
                        (item.kind === 'effect' &&
                          !(
                            pendingInteraction?.turnId === item.turnId &&
                            pendingInteraction.effectId === item.entry.effectId
                          ) &&
                          item.entry.end?.type !== 'effect.unknown' &&
                          (Boolean(plans.get(item.entry.effectId)) ||
                            isHumanInteraction(item.entry) ||
                            Boolean(item.entry.humanRequest))));
                    if (isBundledItem && bundle) {
                      if (item.seq !== bundle.firstSeq) return null;
                      const turn = turns.get(bundle.turnId);
                      const turnDuration =
                        turn?.startedAt !== undefined && turn?.endedAt !== undefined
                          ? durationText(turn.endedAt - turn.startedAt)
                          : undefined;
                      return (
                        <CompletedTurnSummary
                          key={`summary-${bundle.firstSeq}`}
                          interactions={bundle.interactions}
                          planItems={bundle.planItems}
                          activityItems={bundle.activityItems}
                          plans={plans}
                          duration={turnDuration}
                          finalEffectId={turn?.finalEffectId}
                          onInspectInvocation={onInspectInvocation}
                        />
                      );
                    }
                  }
                  if (item.kind === 'activity') {
                    if (!compact)
                      return (
                        <ActivityFlow
                          key={item.seq}
                          items={item.items}
                          turn={turns.get(item.turnId)}
                          agentId={agentId}
                          progress={progress}
                        />
                      );
                    const turn = turns.get(item.turnId);
                    return (
                      <ConversationActivity
                        key={item.seq}
                        items={item.items}
                        plans={plans}
                        current={group === currentGroup && item === last}
                        status={item === last ? status : undefined}
                        historyOpen={openHistories.has(item.seq)}
                        onHistoryOpen={(open) => setHistoryOpen(item.seq, open)}
                        finalEffectId={turn?.finalEffectId}
                        agentId={agentId}
                        progress={progress}
                      />
                    );
                  }
                  if (item.kind === 'user')
                    return (
                      <Message
                        role="user"
                        key={item.seq}
                        header={
                          item.label !== '发送' ? (
                            <span className="input-kind">
                              {item.label === '引导' ? '补充当前任务' : '排队下一任务'}
                            </span>
                          ) : undefined
                        }
                        actions={
                          <>
                            <time dateTime={new Date(item.at).toISOString()}>
                              {new Date(item.at).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </time>
                            <CopyMessageButton text={item.text} label="消息" />
                          </>
                        }
                      >
                        {item.text && <span>{item.text}</span>}
                        {item.images?.map((image, imageIndex) => {
                          const src = `data:${image.mediaType};base64,${image.data}`;
                          const alt = `用户图片 ${imageIndex + 1}`;
                          return (
                            <Button
                              key={imageIndex}
                              variant="ghost"
                              className="user-image-trigger"
                              aria-label={`查看大图：${alt}`}
                              title="点击查看原图"
                              onClick={() => setPreviewImage({ src, alt })}
                            >
                              <img src={src} alt={alt} />
                            </Button>
                          );
                        })}
                      </Message>
                    );
                  if (item.kind === 'notice') {
                    return (
                      <p key={item.seq} className={`conversation-notice ${item.tone}`}>
                        {item.text}
                      </p>
                    );
                  }
                  const turn = turns.get(item.turnId);
                  if (item.kind === 'turn-start')
                    return compact ? (
                      <span id={`turn-${item.turnId}`} key={item.seq} />
                    ) : (
                      <div className="turn-boundary" id={`turn-${item.turnId}`} key={item.seq}>
                        <span>任务 {item.turnId.split(':t').at(-1)}</span>
                        {item.note && <span>{item.note}</span>}
                      </div>
                    );
                  if (item.kind === 'turn-end') {
                    const failed = item.fact.type === 'turn.failed';
                    const errorMessage =
                      item.fact.type === 'turn.failed' ? item.fact.data.error.message : '';
                    const cancelReason =
                      item.fact.type === 'turn.cancelled' ? item.fact.data.reason : undefined;
                    const stats = turn && (
                      <TurnStats
                        compact={compact}
                        onInspectActivity={onInspectActivity}
                        outcome={
                          item.fact.type === 'turn.completed'
                            ? 'completed'
                            : failed
                              ? 'failed'
                              : 'cancelled'
                        }
                        turn={turn}
                        entries={entriesByTurn.get(item.turnId) ?? []}
                      />
                    );
                    const answer = turn?.answer ?? '任务已完成。';
                    // 完成展示最终正文；失败与停止只保留执行回执及必要原因，避免重复状态块。
                    return (
                      <div key={item.seq} className="turn-outcome">
                        {item.fact.type === 'turn.completed' ? (
                          <FinalAnswer
                            text={answer}
                            actions={<CopyMessageButton text={answer} label="答复" />}
                            results={stats}
                          />
                        ) : (
                          <div>
                            {stats}
                            {failed && (
                              <p className="turn-outcome-reason">
                                {taskErrorMessage(errorMessage)}
                              </p>
                            )}
                            {!failed &&
                              cancelReason &&
                              cancelReason !== 'aborted' &&
                              cancelReason !== 'user' && (
                                <p className="turn-outcome-reason">停止原因：{cancelReason}</p>
                              )}
                          </div>
                        )}
                      </div>
                    );
                  }
                  const entry = item.entry;
                  // 当前人工操作优先于效果类型展示，推理结果未知时的对账表单也必须可见。
                  const pending =
                    pendingInteraction?.turnId === item.turnId &&
                    pendingInteraction.effectId === entry.effectId;
                  if (pending)
                    return (
                      <div className="timeline-interaction" key={item.seq}>
                        {pendingInteraction.content}
                      </div>
                    );
                  if (compact && entry.end?.type === 'effect.unknown')
                    return <OperationCard key={item.seq} entry={entry} />;
                  if (entry.effectType === 'INFER')
                    return (
                      <div className="timeline-operation" key={item.seq}>
                        <ProcessNote
                          entry={entry}
                          agentId={agentId}
                          progress={progress}
                          final={turn?.finalEffectId === entry.effectId}
                        />
                        <OperationCard entry={entry} />
                      </div>
                    );
                  const plan = plans.get(entry.effectId);
                  // 计划声明不是执行段落：只保留一行轻量事件，完整步骤点击后阅读，当前计划仍在输入区。
                  if (plan)
                    return (
                      <PlanEventRow
                        key={item.seq}
                        record={plan}
                        ended={turn?.endedAt !== undefined}
                      />
                    );
                  if (isHumanInteraction(entry))
                    return <HumanRecord key={item.seq} entry={entry} />;
                  if (compact && entry.humanRequest)
                    return <HumanRecord key={item.seq} entry={entry} command />;
                  return (
                    <div className="timeline-operation" key={item.seq}>
                      <OperationCard entry={entry} />
                    </div>
                  );
                })}
                {/* 运行中的计划与当前操作同处工作区末尾，随进度原地更新，完成后由 CompletedTurnSummary 收口。 */}
                {compact && group === currentGroup && active && (
                  <CurrentPlan events={events} turnId={group.id} />
                )}
                {/* 阶段提示属于当前工作轮，避免落在整轮外侧叠加底部留白。 */}
                {(!compact || last?.kind !== 'activity') && status}
              </AgentTurn>
            );
          })}
          {pendingInteraction && !pendingLocated && (
            <div className="timeline-interaction">
              <p className="execution-muted">当前询问的起始记录尚未加载。</p>
              {pendingInteraction.content}
            </div>
          )}
        </div>
      </InspectChanges.Provider>
    </TimelineClock.Provider>
  );
}

/** 展开时复用历史工具组和声明组件；已结束过程直展调用明细，避免点击两次折叠。 */
function ProcessRows({
  items,
  plans,
  ended,
  flat = false,
}: {
  items: readonly ActivityItem[];
  plans: Map<string, PlanRecord>;
  ended: boolean;
  flat?: boolean;
  onInspectInvocation?(key: string): void;
}) {
  const rows: ReactNode[] = [];
  let calls: EffectEntry[] = [];
  function flushCalls() {
    const first = calls[0];
    if (!first) return;
    // 工具执行区直接渲染可就地展开的 OperationCard，单条点开即看参数与输出，不跳离当前对话。
    rows.push(
      <ActivityGroup
        key={first.effectId}
        entries={calls}
        flat={flat}
        renderEntry={(entry) => <OperationCard key={entry.effectId} entry={entry} />}
      />,
    );
    calls = [];
  }
  for (const item of items) {
    if (item.kind === 'notice') {
      flushCalls();
      rows.push(
        <p key={item.seq} className="activity-notice">
          {item.text}
        </p>,
      );
      continue;
    }
    const entry = item.entry;
    const plan = plans.get(entry.effectId);
    if (!plan && entry.effectType !== 'INFER') {
      calls.push(...expandBatchEntry(entry));
      continue;
    }
    flushCalls();
    rows.push(
      plan ? (
        <PlanEventRow key={entry.effectId} record={plan} ended={ended} />
      ) : (
        <ProgressParagraph
          key={entry.effectId}
          text={publicProgress(entry)}
          effectId={entry.effectId}
        />
      ),
    );
  }
  flushCalls();
  return <div className="activity-rows">{rows}</div>;
}

/** 汇总过程里的失败与未知调用，给出可直接理解的文字说明。 */
function processAttentionLabel(items: readonly ActivityItem[]): string | undefined {
  const entries = items
    .flatMap((item) =>
      item.kind === 'effect' && item.entry.effectType !== 'INFER'
        ? expandBatchEntry(item.entry)
        : [],
    )
    .filter((entry) => ['error', 'warning'].includes(operationState(entry).tone));
  if (!entries.length) return undefined;
  const unknownCount = entries.filter((entry) => entry.end?.type === 'effect.unknown').length;
  if (unknownCount === entries.length) return `${unknownCount} 项结果未知需确认`;
  const searchCount = entries.filter(
    (entry) =>
      entry.effect?.type === 'CALL' &&
      ['glob', 'grep', 'search'].includes(entry.effect.target.capabilityId),
  ).length;
  if (searchCount === entries.length) return `${searchCount} 次搜索失败`;
  const commandCount = entries.filter(
    (entry) => entry.effect?.type === 'CALL' && entry.effect.target.capabilityId === 'shell',
  ).length;
  if (commandCount === entries.length) return `${commandCount} 次命令失败`;
  return `${entries.length} 项调用需关注`;
}

/** 为已结束的执行过程生成语义化标题，避免只有机械的计数。 */
function processActivityTitle(items: readonly ActivityItem[]): string {
  const calls = items.flatMap((item) =>
    item.kind === 'effect' && item.entry.effectType !== 'INFER' ? expandBatchEntry(item.entry) : [],
  );
  if (!calls.length) return '查看执行过程';
  const inspectCount = calls.filter(
    (entry) =>
      entry.effect?.type === 'CALL' &&
      ['read', 'list', 'glob', 'grep', 'search', 'read-resource'].includes(
        entry.effect.target.capabilityId,
      ),
  ).length;
  if (inspectCount === calls.length) return `已检查 ${calls.length} 项`;
  return `已执行 ${calls.length} 项操作`;
}

/** 完成态横向按事件类型聚合为单行摘要，点击任一分类在当前对话流就地展开，不跳转活动页。 */
function CompletedTurnSummary({
  interactions,
  planItems,
  activityItems,
  plans,
  duration,
  finalEffectId,
  onInspectInvocation,
}: {
  interactions: readonly EffectEntry[];
  planItems: readonly PlanRecord[];
  activityItems: readonly ActivityItem[];
  plans: Map<string, PlanRecord>;
  duration?: string;
  finalEffectId?: string;
  onInspectInvocation?(key: string): void;
}) {
  const [activeTab, setActiveTab] = useState<'interactions' | 'plans' | 'operations' | null>(null);
  const { rows } = useMemo(
    () => readingWindow(activityItems, false, finalEffectId),
    [activityItems, finalEffectId],
  );
  const operationsCount = useMemo(
    () =>
      rows.flatMap((item) =>
        item.kind === 'effect' && item.entry.effectType !== 'INFER'
          ? expandBatchEntry(item.entry)
          : [],
      ).length,
    [rows],
  );
  const attention = useMemo(() => processAttentionLabel(rows), [rows]);
  const hasInteractions = interactions.length > 0;
  const hasPlans = planItems.length > 0;
  const hasOperations = rows.length > 0;
  if (!hasInteractions && !hasPlans && !hasOperations) return null;

  const toggle = (tab: 'interactions' | 'plans' | 'operations') =>
    setActiveTab((prev) => (prev === tab ? null : tab));

  return (
    <div className="completed-summary">
      <div className="completed-summary-bar" role="group" aria-label="本轮执行摘要">
        {hasInteractions && (
          <Button
            variant="ghost"
            size="xs"
            className="completed-summary-pill"
            aria-expanded={activeTab === 'interactions'}
            data-active={activeTab === 'interactions' || undefined}
            onClick={() => toggle('interactions')}
          >
            <Icon name="info" size="xs" />
            <span>{`${interactions.length} 次交互`}</span>
            <Icon name="chevron-right" size="xs" className="completed-summary-chevron" />
          </Button>
        )}
        {hasPlans && (
          <Button
            variant="ghost"
            size="xs"
            className="completed-summary-pill"
            aria-expanded={activeTab === 'plans'}
            data-active={activeTab === 'plans' || undefined}
            onClick={() => toggle('plans')}
          >
            <Icon name="list" size="xs" />
            <span>{`${planItems.length} 次计划`}</span>
            <Icon name="chevron-right" size="xs" className="completed-summary-chevron" />
          </Button>
        )}
        {hasOperations && (
          <Button
            variant="ghost"
            size="xs"
            className="completed-summary-pill"
            aria-expanded={activeTab === 'operations'}
            data-active={activeTab === 'operations' || undefined}
            data-tone={attention ? 'warning' : undefined}
            onClick={() => toggle('operations')}
          >
            <Icon name={attention ? 'alert' : 'check'} size="xs" />
            <span>{operationsCount > 0 ? `${operationsCount} 项操作` : '查看过程'}</span>
            <Icon name="chevron-right" size="xs" className="completed-summary-chevron" />
          </Button>
        )}
        {duration && <span className="completed-summary-duration">{`· ${duration}`}</span>}
        {attention && <span className="completed-summary-attention">{`· ${attention}`}</span>}
      </div>
      {hasInteractions && activeTab === 'interactions' && (
        <div className="completed-summary-panel">
          {interactions.map((entry) => (
            <HumanRecord
              key={entry.effectId}
              entry={entry}
              command={Boolean(entry.humanRequest && !isHumanInteraction(entry))}
            />
          ))}
        </div>
      )}
      {hasPlans && activeTab === 'plans' && (
        <div className="completed-summary-panel">
          {planItems.map((plan) => (
            <PlanEventRow key={plan.plan.planId + ':' + plan.plan.revision} record={plan} ended />
          ))}
        </div>
      )}
      {hasOperations && activeTab === 'operations' && (
        <div className="completed-summary-panel">
          <Trace density="compact">
            <ProcessRows items={rows} plans={plans} ended flat onInspectInvocation={onInspectInvocation} />
          </Trace>
        </div>
      )}
    </div>
  );
}

/** 进行中的阅读节奏：保留最近一条非复核里程碑与紧随其后的工具摘要，更早过程收进前置折叠行；已结束的 Turn 由 CompletedTurnSummary 承接。 */
function ConversationActivity({
  items,
  current,
  finalEffectId,
  agentId,
  progress,
  plans,
  status,
  historyOpen,
  onHistoryOpen,
}: {
  historyOpen: boolean;
  onHistoryOpen(open: boolean): void;
  status?: ReactNode;
  items: readonly ActivityItem[];
  current: boolean;
  finalEffectId?: string;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  plans: Map<string, PlanRecord>;
}) {
  const latest = items.at(-1);
  const entry = latest?.kind === 'effect' ? latest.entry : undefined;
  const open = current && entry?.effectType === 'INFER' && !entry.end ? entry : undefined;
  const frame = useInferenceFrame(agentId, open?.effectId, progress);
  const { rows } = useMemo(
    () => readingWindow(items, current, finalEffectId),
    [items, current, finalEffectId],
  );

  const splitIndex = useMemo(() => {
    // 非当前活跃的早期分段（如人工交互或补充输入之前）整体收起，避免历史段落抢占当前进展。
    if (!current) return rows.length;
    if (frame?.content && open) return rows.length;
    for (let index = rows.length - 1; index >= 0; index--) {
      const item = rows[index]!;
      if (
        item.kind === 'effect' &&
        item.entry.effectType === 'INFER' &&
        !item.entry.reviewCandidate &&
        publicProgress(item.entry)
      ) {
        return index;
      }
    }
    return -1;
  }, [rows, current, frame?.content, open]);

  const milestone =
    splitIndex >= 0 && splitIndex < rows.length
      ? (rows[splitIndex] as Extract<ActivityItem, { kind: 'effect' }>)
      : undefined;
  const earlierRows = useMemo(
    () => (splitIndex > 0 ? rows.slice(0, splitIndex) : []),
    [rows, splitIndex],
  );
  const trailingRows = useMemo(() => {
    const start = milestone ? splitIndex + 1 : 0;
    return rows
      .slice(start)
      .filter(
        (item) => !(status && item === latest && latest.kind === 'effect' && !latest.entry.end),
      );
  }, [rows, milestone, splitIndex, status, latest]);

  const trailingAttention = useMemo(() => processAttentionLabel(trailingRows), [trailingRows]);
  const trailingTitle = useMemo(() => processActivityTitle(trailingRows), [trailingRows]);
  const earlierAttention = useMemo(() => processAttentionLabel(earlierRows), [earlierRows]);
  const [trailingOpen, setTrailingOpen] = useState(false);

  return (
    <>
      {earlierRows.length > 0 && (
        <Trace density="compact" className="activity-history">
          <TraceCollapsible open={historyOpen} onOpenChange={onHistoryOpen}>
            <TraceCollapsibleTrigger aria-label="查看此前过程">
              <TraceLine status={earlierAttention ? 'warning' : undefined}>
                {earlierAttention && (
                  <TraceIcon>
                    <Icon name="alert" size="sm" />
                  </TraceIcon>
                )}
                <TraceTitle>查看此前过程</TraceTitle>
                {earlierAttention && (
                  <TraceDescription data-tone="error">· {earlierAttention}</TraceDescription>
                )}
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <ProcessRows items={earlierRows} plans={plans} ended={false} flat />
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
      )}
      {frame?.content && open ? (
        <ProgressParagraph
          key={open.effectId}
          text={frame.content}
          effectId={open.effectId}
          preview={previewState(frame)}
          streaming={frame.phase === 'generating'}
        />
      ) : (
        milestone && (
          <ProgressParagraph
            key={milestone.entry.effectId}
            text={publicProgress(milestone.entry)}
            effectId={milestone.entry.effectId}
          />
        )
      )}
      {trailingRows.length > 0 && (
        <Trace density="compact" className="activity-history">
          <TraceCollapsible open={trailingOpen} onOpenChange={setTrailingOpen}>
            <TraceCollapsibleTrigger aria-label="查看执行过程">
              <TraceLine status={trailingAttention ? 'warning' : undefined}>
                {trailingAttention && (
                  <TraceIcon>
                    <Icon name="alert" size="sm" />
                  </TraceIcon>
                )}
                <TraceTitle>{trailingTitle}</TraceTitle>
                {trailingAttention && (
                  <TraceDescription data-tone="error">· {trailingAttention}</TraceDescription>
                )}
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <ProcessRows items={trailingRows} plans={plans} ended={false} flat />
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
      )}
      {status}
    </>
  );
}

/** 完整活动视图保留推理与调用的原始次序。 */
function ActivityFlow({
  items,
  turn,
  agentId,
  progress,
}: {
  items: readonly ActivityItem[];
  turn?: TurnPresentation;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
}) {
  const ended = turn?.endedAt !== undefined;
  const { earlier, recent } = activityWindow(items, ended);
  const isVisible = (item: ActivityItem) => {
    if (item.kind === 'notice' || item.entry.effectType !== 'INFER') return true;
    if (!item.entry.end) return item.entry.effectId !== turn?.finalEffectId;
    const content = inferenceContent(item.entry, progress?.[item.entry.effectId]);
    return !!content.reasoning || (item.entry.effectId !== turn?.finalEffectId && !!content.text);
  };
  const history = earlier.filter(isVisible);
  const historyCalls = history.filter(
    (item) => item.kind === 'effect' && item.entry.effectType !== 'INFER',
  ).length;
  const historyInferences = history.filter(
    (item) => item.kind === 'effect' && item.entry.effectType === 'INFER',
  ).length;
  if (!history.length && !recent.some(isVisible)) return null;
  const renderItems = (list: readonly ActivityItem[]) => (
    <>
      {list.map((item) => {
        if (item.kind === 'notice')
          return (
            <p key={item.seq} className="activity-notice">
              {item.text}
            </p>
          );
        return item.entry.effectType === 'INFER' ? (
          <InferenceActivity
            key={item.seq}
            entry={item.entry}
            agentId={agentId}
            progress={progress}
            final={item.entry.effectId === turn?.finalEffectId}
          />
        ) : (
          <OperationCard key={item.seq} entry={item.entry} />
        );
      })}
    </>
  );
  return (
    <div className="activity-flow">
      {history.length > 0 && (
        <Collapsible className="activity-history">
          <CollapsibleTrigger>
            <Icon name="chevron-right" size="xs" />
            <span>{ended ? '过程记录' : '较早活动'}</span>
            {historyCalls > 0 ? (
              <small>{historyCalls} 项调用</small>
            ) : historyInferences > 0 ? (
              <small>{historyInferences} 次推理</small>
            ) : null}
            {turn?.startedAt === undefined && <small>仅已加载记录</small>}
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted>
            <div className="activity-rows">{renderItems(history)}</div>
          </CollapsibleContent>
        </Collapsible>
      )}
      <div className="activity-rows">{renderItems(recent)}</div>
    </div>
  );
}

/** 推理与工具按所属效果原位交错；思考、公开进度各用统一 Trace 行。 */
function InferenceActivity({
  entry,
  agentId,
  progress,
  final = false,
}: {
  entry: EffectEntry;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  final?: boolean;
}) {
  const frame = useInferenceFrame(agentId, entry.end ? undefined : entry.effectId, progress);
  const content = inferenceContent(entry, frame);
  const text = final ? undefined : content.text;
  if (!text && !content.reasoning) return null;
  const preview = (text || content.reasoning || '').replace(/\s+/g, ' ').trim();
  return (
    <>
      {content.reasoning && <Reasoning text={content.reasoning} running={!content.result} />}
      {text && (
        <Tool
          title="公开进度"
          description={preview}
          status={!content.result ? 'running' : undefined}
          icon={<Icon name="spark" size="sm" />}
        >
          <Markdown text={text} />
          {!content.result && (
            <p className="execution-muted">
              {frame?.phase === 'interrupted' ? '推理已中断。' : ''}临时内容，尚未作为正式回复提交。
            </p>
          )}
        </Tool>
      )}
    </>
  );
}

function inferenceContent(entry: EffectEntry, frame?: Snapshot<InferenceProgress>) {
  const result =
    entry.end?.type === 'effect.completed' && entry.end.data.effectType === 'INFER'
      ? entry.end.data.result
      : undefined;
  // 临时流只在结果尚未提交时显示，不能把中断预览标作正式事实。
  return {
    text: result ? assistantText(result.content) : frame?.content,
    reasoning: result?.reasoning || (!result ? frame?.reasoning : undefined),
    result,
  };
}

/** 临时流的阶段文案区分仍在生成与已中断，避免把中断预览读成正在进行的答复。 */
function previewState(frame: Snapshot<InferenceProgress>) {
  if (frame.phase === 'interrupted') return '已中断 · 未提交';
  if (frame.phase === 'settled') return '待提交';
  return '生成中 · 未提交';
}

function CopyMessageButton({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  useEffect(() => {
    if (status === 'idle') return;
    const timer = window.setTimeout(() => setStatus('idle'), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);
  const tip =
    status === 'copied' ? '已复制' : status === 'error' ? '复制失败，点击重试' : `复制${label}`;
  return (
    <MessageActions>
      <MessageAction
        className="message-copy"
        tooltip={tip}
        aria-label={
          status === 'copied'
            ? `${label}已复制`
            : status === 'error'
              ? '复制失败，点击重试'
              : `复制${label}`
        }
        onClick={() => {
          void navigator.clipboard
            .writeText(text)
            .then(() => setStatus('copied'))
            .catch(() => setStatus('error'));
        }}
      >
        <Icon
          name={status === 'copied' ? 'check' : status === 'error' ? 'alert' : 'copy'}
          size="sm"
        />
        <span role="status">
          {status === 'copied' ? '已复制' : status === 'error' ? '复制失败' : ''}
        </span>
      </MessageAction>
    </MessageActions>
  );
}

/** 答复底部优先提供操作入口；模型与累计用量按需查看，不挤占正文阅读。 */
function TurnStats({
  turn,
  entries,
  outcome,
  compact,
  onInspectActivity,
}: {
  compact?: boolean;
  onInspectActivity?(): void;
  turn: TurnPresentation;
  entries: EffectEntry[];
  outcome: 'completed' | 'failed' | 'cancelled';
}) {
  const attention = entries.filter(
    (entry) =>
      entry.effectType !== 'INFER' && ['error', 'warning'].includes(operationState(entry).tone),
  );
  const hasFileChanges = taskChanges(entries).length > 0;
  // 简版纯问答（无工具调用、无文件改动、无异常）不额外渲染底部完成栏，避免打断阅读节奏。
  if (
    compact &&
    outcome === 'completed' &&
    turn.operations === 0 &&
    attention.length === 0 &&
    !hasFileChanges
  ) {
    return null;
  }
  // 文件属于任务产出；状态与运行指标统一放在分割线后的回执区。
  return (
    <>
      <TaskInsights entries={entries} complete={turn.startedAt !== undefined} />
      <div className="turn-execution-receipt">
        <TurnSummary
          status={outcome}
          calls={compact ? undefined : turn.operations}
          duration={
            turn.startedAt !== undefined && turn.endedAt !== undefined
              ? durationText(turn.endedAt - turn.startedAt)
              : undefined
          }
          attention={
            !compact &&
            attention.length > 0 && (
              <span className="turn-attention" title="调用存在失败或未知结果；不代表整轮任务失败">
                <Icon name="alert" size="xs" />
                {attention.length} 项需关注
              </span>
            )
          }
        >
          <InteractionRecord
            keepMounted={!compact}
            title="执行详情"
            icon={<Icon name="info" size="sm" />}
            meta={compact ? undefined : `${turn.inferenceSteps} 次推理`}
          >
            <div className="turn-execution-summary">
              {turn.startedAt !== undefined && turn.endedAt !== undefined && (
                <span>
                  <Icon name="clock" size="xs" />
                  {durationText(turn.endedAt - turn.startedAt)}
                </span>
              )}
              {compact ? (
                <>
                  <span>
                    {turn.startedAt === undefined ? '已加载 ' : ''}
                    {turn.operations} 次工具调用
                  </span>
                  {turn.operations > 0 && onInspectActivity && (
                    <Button variant="link" size="xs" onClick={onInspectActivity}>
                      查看全部活动
                    </Button>
                  )}
                </>
              ) : (
                <ExecutionRecords entries={entries} complete={turn.startedAt !== undefined} />
              )}
            </div>
            <div className="turn-fact-groups">
              <section className="turn-fact-group">
                <h4>执行</h4>
                <dl>
                  {turn.endedAt !== undefined && (
                    <div>
                      <dt>结束时间</dt>
                      <dd>{new Date(turn.endedAt).toLocaleString()}</dd>
                    </div>
                  )}
                  <div>
                    <dt>推理次数</dt>
                    <dd>{turn.inferenceSteps} 次</dd>
                  </div>
                  {turn.models.length > 0 && (
                    <div>
                      <dt>模型</dt>
                      <dd>
                        <code className="turn-fact-model">{turn.models.join(', ')}</code>
                      </dd>
                    </div>
                  )}
                </dl>
              </section>
              <section className="turn-fact-group">
                <h4>用量</h4>
                {turn.hasUsage ? (
                  <dl>
                    <div>
                      <dt>{turn.usageIncomplete ? '已知累计用量' : '累计用量'}</dt>
                      <dd>
                        {(turn.usage.promptTokens + turn.usage.completionTokens).toLocaleString()}{' '}
                        tokens （输入 {turn.usage.promptTokens.toLocaleString()} / 输出{' '}
                        {turn.usage.completionTokens.toLocaleString()}）
                      </dd>
                    </div>
                    <div>
                      <dt>缓存读取 / 写入</dt>
                      <dd>
                        {turn.usage.cacheReadTokens?.toLocaleString() ?? '未知'} /{' '}
                        {turn.usage.cacheWriteTokens?.toLocaleString() ?? '未知'}
                      </dd>
                    </div>
                    <div>
                      <dt>最近一次输入</dt>
                      <dd>{turn.latestInputTokens?.toLocaleString() ?? '未知'}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="turn-fact-empty">未返回用量</p>
                )}
              </section>
            </div>
            {turn.hasUsage && (
              <p className="turn-detail-note">
                {turn.usageIncomplete && '部分推理未返回用量，实际总量未知。'}
                缓存属于输入，不重复计入总量；累计用量不代表当前上下文占用或费用。
              </p>
            )}
          </InteractionRecord>
        </TurnSummary>
      </div>
    </>
  );
}

/** 公开过程正文与思考分开呈现，内部思考不能替代模型对用户的进度说明。 */
function ProcessNote({
  entry,
  agentId,
  progress,
  final = false,
}: {
  entry: EffectEntry;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  final?: boolean;
}) {
  const frame = useInferenceFrame(agentId, entry.end ? undefined : entry.effectId, progress);
  const { result, reasoning, text: content } = inferenceContent(entry, frame);
  const text = final ? '' : content;
  if (!text && !reasoning) return null;
  return (
    <div className="process-message">
      {reasoning && (
        <Reasoning text={reasoning} running={!result && frame?.phase === 'generating'} />
      )}
      {text && (
        <div className="process-commentary">
          <Markdown text={text} streaming={!result && frame?.phase === 'generating'} />
        </div>
      )}
      {frame?.phase === 'interrupted' && !result && (
        <p className="execution-muted">中断前的临时内容，未作为正式回复提交。</p>
      )}
    </div>
  );
}

/** 计划事件只占一行：版本与步骤变化在点击后阅读，不把步骤列表铺进执行正文。 */
function PlanEventRow({
  record: { plan: declaration, previous, kind, versions },
  ended = false,
}: {
  record: PlanRecord;
  ended?: boolean;
}) {
  const plan = kind === 'created' || kind === 'snapshot' ? versions.at(-1)! : declaration;
  if (kind === 'progress') return null;
  const completed = plan.steps.filter((step) => step.status === 'completed').length;
  const complete = completed === plan.steps.length;
  return (
    <Trace density="compact" aria-label="计划事件">
      <Plan
        title={`${ended && !complete ? '计划未完成 · 执行已结束' : complete && kind !== 'revised' ? '计划已完成' : kind === 'created' ? '已创建计划' : kind === 'snapshot' ? '已加载计划声明' : '已调整计划'} · ${declaration.title}`}
        description={
          ended && !complete ? `结束时计划记录为 ${completed}/${plan.steps.length}` : undefined
        }
        icon={<Icon name={complete ? 'check' : 'list'} size="sm" />}
        defaultOpen={!ended && !complete}
        executionStopped={ended}
        showProgress={false}
        showStepStatus={false}
        steps={plan.steps.map((step, index) => ({
          id: `${index}`,
          text: step.text,
          status: step.status === 'in_progress' ? 'running' : step.status,
        }))}
      >
        {kind === 'snapshot' && <p>创建及更早的声明尚未加载。</p>}
        {plan.explanation && <p className="plan-explanation">{plan.explanation}</p>}
        {kind === 'created' && versions.length > 1 && (
          <PlanHistory
            versions={versions.map((version) => ({
              revision: version.revision,
              title: version.title,
              steps: version.steps.map((step, index) => ({
                id: `${index}`,
                text: step.text,
                status: step.status === 'in_progress' ? 'running' : step.status,
              })),
            }))}
          />
        )}
        {kind === 'revised' &&
          (previous ? (
            <PlanHistory
              versions={[
                {
                  revision: previous.revision,
                  title: previous.title,
                  steps: previous.steps.map((step, index) => ({
                    id: `${index}`,
                    text: step.text,
                    status: step.status === 'in_progress' ? 'running' : step.status,
                  })),
                },
              ]}
            />
          ) : (
            <p>前一版声明尚未加载。</p>
          ))}
      </Plan>
    </Trace>
  );
}

/** 已回答与已授权各自取已提交事实；结束或取消不补造人类答案。 */
function HumanRecord({ entry, command = false }: { entry: EffectEntry; command?: boolean }) {
  const effect = entry.effect;
  const input = effect?.type === 'CALL' ? record(effect.input) : {};
  const question = typeof input.reason === 'string' ? input.reason : entry.humanRequest?.reason;
  const end = entry.end;
  const result =
    end?.type === 'effect.completed' && end.data.effectType === 'CALL' && !command
      ? record(end.data.result.value)
      : undefined;
  const answered = result && typeof result.approved === 'boolean';
  const response = result && typeof result.response === 'string' ? result.response : '';
  const label = command
    ? entry.humanRequest?.resumed
      ? '已授权本次命令'
      : end
        ? '授权请求已结束'
        : '等待授权'
    : answered
      ? result.approved
        ? '已回答'
        : '已拒绝回答'
      : end
        ? '询问已结束 · 未记录回答'
        : entry.humanRequest?.resumed
          ? '回答已提交，正在同步记录'
          : '等待回答';
  return (
    <InteractionRecord
      title={label}
      icon={<Icon name={command ? 'shield' : answered ? 'check' : 'info'} size="sm" />}
      /* 回答收成一行；没有回答时回退显示原问题，不补造人类答案。 */
      meta={response ? `· ${response}` : question ? `· ${question}` : undefined}
    >
      <div className="human-record-body">
        {question && <p>{question}</p>}
        {command && typeof input.command === 'string' && (
          <pre>
            <code>{input.command}</code>
          </pre>
        )}
        {command && end && (
          <p>
            {operationState(entry).label} ·{' '}
            {operationState(entry).detail ?? operationSummary(entry).title}
          </p>
        )}
        {response && <p className="human-response">{response}</p>}
        {end?.type === 'effect.cancelled' && <p>{end.data.reason}</p>}
      </div>
    </InteractionRecord>
  );
}

/** 整条执行流只有一个当前状态，等待卡片已表达暂停时不重复显示。 */
function ExecutionStatus({
  entries,
  agentId,
  progress,
  cancelling,
  paused,
  compact,
  onInspectInvocation,
}: {
  compact?: boolean;
  onInspectInvocation?(key: string): void;
  entries: EffectEntry[];
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  cancelling: boolean;
  paused: boolean;
}) {
  const current = [...entries]
    .reverse()
    .find((entry) => !entry.abandonedReason && (!entry.end || entry.end.type === 'effect.unknown'));
  const state = current ? operationState(current) : undefined;
  const frame = useInferenceFrame(
    agentId,
    current?.effectType === 'INFER' ? current.effectId : undefined,
    progress,
  );
  const contextActivity = current?.effectType === 'INFER' ? contextStatus(current) : undefined;
  if (contextActivity && current && frame?.phase !== 'interrupted') {
    return <ContextCompactionStatus entry={current} cancelling={cancelling} paused={paused} />;
  }
  // 已收到正文时由原位流式预览承担反馈，不重复放一条普通等待状态。
  if (
    !cancelling &&
    !paused &&
    frame &&
    frame.phase !== 'interrupted' &&
    frame.content &&
    state?.tone !== 'warning' &&
    state?.tone !== 'error'
  )
    return null;
  const action =
    compact && current && current.effectType !== 'INFER' ? operationDisplay(current) : undefined;
  const last = entries.at(-1);
  const diagnostic =
    !current && last && operationState(last).tone === 'error'
      ? `${operationState(last).label} · ${operationSummary(last).target || operationSummary(last).title}`
      : undefined;
  const target =
    current?.effect?.type === 'CALL_BATCH'
      ? `1 批 · ${current.effect.calls.length} 项`
      : action?.target;
  const stage = cancelling
    ? '正在等待停止确认…'
    : paused
      ? '执行已暂停，等待处理'
      : state?.tone === 'warning' || state?.tone === 'error'
        ? state.label
        : frame?.phase === 'interrupted'
          ? '推理已中断，等待确认'
          : current?.effectType === 'INFER'
            ? frame?.content
              ? '正在生成回复'
              : frame?.reasoning
                ? '正在思考…'
                : '等待模型响应…'
            : current && action
              ? `${state?.label} · ${action.title} ${target}`
              : current
                ? `正在${operationSummary(current).title}`
                : (diagnostic ?? '正在处理任务');
  // 当前阶段属于活动强调；警告与错误仍由独立语义色表达，避免把等待确认误画成普通进度。
  const tone =
    state?.tone === 'warning'
      ? 'is-warning'
      : state?.tone === 'error' || diagnostic
        ? 'is-error'
        : 'is-active';
  return (
    <div className={`execution-stage-footer ${tone}`} role="status">
      {tone === 'is-active' && !paused && !cancelling && frame?.phase !== 'interrupted' ? (
        <Spinner size="xs" />
      ) : (
        <Icon name={tone === 'is-active' ? 'spark' : 'alert'} size="sm" />
      )}
      {action && current && onInspectInvocation && !cancelling && !paused ? (
        <Button
          variant="link"
          size="xs"
          className="execution-current-action"
          title={stage}
          onClick={() => onInspectInvocation(`${current.turnId}/${current.effectId}`)}
        >
          {stage}
        </Button>
      ) : (
        <span title={stage}>{stage}</span>
      )}
      {action && current?.startedAt !== undefined && !current.end && !current.suspendedReason && (
        <small>
          <TimelineDuration startedAt={current.startedAt} />
        </small>
      )}
    </div>
  );
}

function ExecutionRecords({ entries, complete }: { entries: EffectEntry[]; complete: boolean }) {
  const [open, setOpen] = useState(false);
  const inspectChanges = useContext(InspectChanges);
  const operations = entries.filter((entry) => entry.effectType !== 'INFER');
  if (!operations.length) return null;
  const attention = operations.filter((entry) =>
    ['error', 'warning'].includes(operationState(entry).tone),
  ).length;
  return (
    <>
      <Button
        variant="link"
        size="xs"
        className="execution-records-trigger"
        onClick={() => setOpen(true)}
      >
        <Icon name="terminal" size="xs" />
        <span>{operations.length} 项工具调用</span>
        {attention > 0 && <span className="process-attention">· {attention} 项需关注</span>}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="工具调用记录"
        description={`${operations.length} 项调用${attention > 0 ? ` · ${attention} 项需关注` : ''}`}
        size="large"
        className="execution-history-dialog"
        actions={
          <Button variant="secondary" onClick={() => setOpen(false)}>
            关闭
          </Button>
        }
      >
        {open && (
          <div className="execution-history-shell">
            <div className="live-execution-rows" tabIndex={0} aria-label="历史执行列表，可滚动查看">
              {entries.map((entry) =>
                entry.effectType === 'INFER' ? (
                  <ProcessNote key={entry.effectId} entry={entry} />
                ) : (
                  <OperationCard key={entry.effectId} entry={entry} />
                ),
              )}
            </div>
            <InspectChanges.Provider
              value={
                inspectChanges
                  ? (turnId, path) => {
                      setOpen(false);
                      inspectChanges(turnId, path);
                    }
                  : undefined
              }
            >
              <TaskInsights entries={entries} complete={complete} />
            </InspectChanges.Provider>
          </div>
        )}
      </Dialog>
    </>
  );
}

/** 工具行与其他执行 Trace 同构；参数与结果就地展开，去除重复摘要与深层嵌套。 */
function OperationCard({ entry }: { entry: EffectEntry }) {
  const display = operationDisplay(entry);
  const status = operationState(entry);
  const cmd = commandResult(entry);
  const hasCommandResult = Boolean(cmd);
  const isBatch = entry.effect?.type === 'CALL_BATCH';
  const lineDescription = compactPathLabel(display.primary, display.directory);
  const traceMeta = operationTraceMeta(entry);
  const headerTarget =
    !hasCommandResult && !isBatch && display.target && display.target !== display.primary
      ? display.target
      : undefined;
  const statusBadge =
    status.tone === 'ok'
      ? null
      : cmd && cmd.exitCode !== 0
        ? `退出码 ${cmd.exitCode}`
        : status.label;
  return (
    <Tool
      title={display.title}
      description={lineDescription}
      status={traceStatus(status.tone)}
      icon={status.tone === 'running' ? undefined : <Icon name={display.icon} size="sm" />}
      meta={
        <>
          {entry.humanRequest?.resumed && (
            <span
              className="operation-authorization"
              title="已授权本次命令；不代表执行成功"
              aria-label="已授权本次命令"
            >
              <Icon name="shield" size="xs" />
            </span>
          )}
          {traceMeta?.kind === 'range' && (
            <span className="trace-meta-range">{traceMeta.text}</span>
          )}
          {traceMeta?.kind === 'diff' && (traceMeta.added > 0 || traceMeta.removed > 0) && (
            <span className="trace-meta-diff">
              {traceMeta.added > 0 && <span className="trace-meta-added">+{traceMeta.added}</span>}
              {traceMeta.removed > 0 && (
                <span className="trace-meta-removed">-{traceMeta.removed}</span>
              )}
            </span>
          )}
          {statusBadge && (
            <TraceDescription data-tone={traceTone(status.tone)}>{statusBadge}</TraceDescription>
          )}
        </>
      }
    >
      <div className="operation-card-body">
        <OperationFacts entry={entry} />
        {entry.humanRequest && <HumanRecord entry={entry} command />}
        {display.detail && (!hasCommandResult || display.detail !== commandResult(entry)?.cwd) && (
          <p className="execution-muted">{display.detail}</p>
        )}
        <OperationResult entry={entry} title={headerTarget} />
      </div>
    </Tool>
  );
}

/** 耗时与重试属于单次操作详情，正常完成时不重复堆叠「已完成」字样。 */
function OperationFacts({ entry }: { entry: EffectEntry }) {
  const state = operationState(entry);
  const finishedAt =
    entry.end && 'finishedAt' in entry.end.data ? entry.end.data.finishedAt : undefined;
  const duration =
    entry.end && 'durationMs' in entry.end.data ? entry.end.data.durationMs : undefined;
  const hasDuration =
    duration !== undefined ||
    (entry.startedAt !== undefined && (finishedAt !== undefined || !entry.end));
  const parts: ReactNode[] = [];
  if (state.tone !== 'ok') parts.push(state.label);
  if (hasDuration) {
    parts.push(
      <TimelineDuration
        key="dur"
        startedAt={entry.startedAt}
        endedAt={finishedAt}
        durationMs={duration}
      />,
    );
  }
  if (entry.attempt > 1) parts.push(`第 ${entry.attempt} 次尝试`);
  if (!parts.length) return null;
  return (
    <p className="execution-muted">
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? ' · ' : ''}
          {part}
        </span>
      ))}
    </p>
  );
}

function OperationResult({ entry, title }: { entry: EffectEntry; title?: string }) {
  const end = entry.end;
  if (!end)
    return (
      <p className="execution-muted">
        {entry.suspendedReason ? '请在下方回答后继续。' : '正在等待能力返回结果。'}
      </p>
    );
  if (end.type !== 'effect.completed') return null;
  const data = end.data;
  if (data.effectType === 'CALL') {
    if (entry.effect?.type === 'CALL' && entry.effect.interaction === 'human') {
      const reply = record(data.result.value);
      return (
        <p>
          {reply.approved ? '已回答' : '已拒绝回答'}
          {typeof reply.response === 'string' && reply.response ? ` · ${reply.response}` : ''}
        </p>
      );
    }
    const command = commandResult(entry);
    if (command) return <TerminalOutput command={command} />;
    const change = fileChange(entry);
    if (change)
      return <AppliedChange before={change.before} after={change.after} path={change.path} />;
    if (entry.effect?.type === 'CALL' && entry.effect.target.capabilityId === 'delegate') {
      const delegated = record(data.result.value);
      if (typeof delegated.output === 'string' && delegated.output) {
        return <OutputBlock text={delegated.output} title={title} />;
      }
    }
    return (
      <OutputBlock
        text={String(record(data.result.value).output ?? JSON.stringify(data.result.value))}
        title={title}
      />
    );
  }
  if (data.effectType === 'CALL_BATCH') {
    const calls = entry.effect?.type === 'CALL_BATCH' ? entry.effect.calls : [];
    return (
      <div className="execution-batch-results">
        {data.result.results.map((item, index) => {
          const call = calls[index];
          const input = call ? record(call.input) : {};
          const rawLabel =
            typeof input.path === 'string'
              ? input.path
              : typeof input.pattern === 'string'
                ? input.pattern
                : typeof input.task === 'string'
                  ? input.task
                  : (call?.toolName ?? `调用 #${index + 1}`);
          if (item.status === 'failed') {
            return (
              <div key={call?.toolCallId ?? index} className="execution-batch-row is-error">
                <code>{rawLabel}</code>
                <span>{`失败：${item.error.message}`}</span>
              </div>
            );
          }
          const detail = item.result.isError ? '未成功' : '已完成';
          return (
            <div key={call?.toolCallId ?? index} className="execution-batch-row">
              <code>{rawLabel}</code>
              <span>{detail}</span>
            </div>
          );
        })}
      </div>
    );
  }
  return <OutputBlock text={JSON.stringify(data.result, null, 2)} />;
}

/** 时间只影响耗时文本；结束事实或显式预览时间均不启动定时器。 */
function TimelineDuration(props: {
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  displayTime?: number;
}) {
  const clock = useContext(TimelineClock);
  return (
    <ElapsedTime
      {...props}
      running={clock.active}
      displayTime={props.displayTime ?? clock.displayTime}
    />
  );
}
