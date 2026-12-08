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
  ScrollArea,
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
import type { InferenceProgress, Snapshot, TaskPlan } from '@archer/contracts';
/** 正式消息来自已提交事实，生成中的正文使用独立的临时预览。 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ElapsedTime } from './ElapsedTime';
import { useEffectProgress } from '../../store/progress';
import { useSubagentTasks, type SubagentLink } from '../../hooks/use-subagents';
import { isDelegateEntry } from '../../lib/subagent';
import { SubagentTaskList } from './SubagentList';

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
import {
  isActivityDeclaration,
  isPlanDeclaration,
  planRecords,
  taskChanges,
  taskPlan,
  type PlanRecord,
} from '../../lib/task-insights';
import {
  activitySections,
  activityWindow,
  publicProgress,
  readingSegments,
  readingWindow,
  type ReadingSegment,
  isHumanInteraction,
  turnPresentations,
  type TranscriptSection,
  type ActivityItem,
  type ActivityStage,
  type TurnPresentation,
} from '../../lib/transcript';
import { traceStatus, traceTone } from './trace-status';

const TimelineClock = createContext({
  active: false,
  displayTime: undefined as number | undefined,
});

const OpenWorkspaceFile = createContext<
  ((path: string, startLine?: number, endLine?: number) => void) | undefined
>(undefined);

type TurnRecordSection = Extract<TranscriptSection, { kind: 'activity' | 'effect' }>;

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

interface SubagentRenderValue {
  links: ReadonlyMap<string, SubagentLink>;
  renderChildTimeline(params: {
    events: readonly TimelineEvent[];
    active: boolean;
    agentId?: string;
  }): ReactNode;
}

const SubagentRenderContext = createContext<SubagentRenderValue>({
  links: new Map(),
  renderChildTimeline: () => null,
});

function SubagentGroup({ entries }: { entries: readonly EffectEntry[] }) {
  const { links, renderChildTimeline } = useContext(SubagentRenderContext);
  return (
    <SubagentTaskList entries={entries} links={links} renderChildTimeline={renderChildTimeline} />
  );
}

export function EventTimeline({
  events,
  active,
  agentId,
  progress,
  onInspectChanges,
  onOpenWorkspaceFile,
  onOpenDocument,
  onDownloadFile,
  cancellingTurnId,
  executionPaused = false,
  pendingInteraction: pendingSnapshot,
  compact = false,
  onInspectActivity,
  displayTime,
}: {
  /** 固定预览可显式注入展示时钟，正式页面省略后按本机时间更新。 */
  displayTime?: number;
  compact?: boolean;
  onInspectActivity?(): void;
  pendingInteraction?: { turnId: string; effectId: string; content: ReactNode };
  cancellingTurnId?: string;
  executionPaused?: boolean;
  onInspectChanges?(turnId: string, path?: string): void;
  onOpenWorkspaceFile?(path: string, startLine?: number, endLine?: number): void;
  onOpenDocument?(path: string): Promise<void>;
  onDownloadFile?(path: string): Promise<Blob>;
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
  // 回执按整轮收集已加载记录，时间线分组仍负责保留用户输入和交互的历史位置。
  const recordsByTurn = useMemo(() => {
    const grouped = new Map<string, TurnRecordSection[]>();
    if (!compact) return grouped;
    for (const section of sections) {
      if (section.kind !== 'activity' && section.kind !== 'effect') continue;
      const turn = turns.get(section.turnId);
      if (turn?.endedAt === undefined) continue;
      let record: TurnRecordSection = section;
      if (section.kind === 'activity') {
        const { rows } = readingWindow(section.items, false, turn.finalEffectId);
        if (!rows.length) continue;
        record = { ...section, items: rows };
      } else if (isActivityDeclaration(section.entry)) {
        continue;
      }
      const records = grouped.get(section.turnId) ?? [];
      records.push(record);
      grouped.set(section.turnId, records);
    }
    return grouped;
  }, [compact, sections, turns]);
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
  const allEntries = useMemo(() => [...entriesByTurn.values()].flat(), [entriesByTurn]);
  const plans = useMemo(() => planRecords(allEntries), [allEntries]);
  const subagentLinks = useSubagentTasks({ agentId, entries: allEntries });
  const subagentContext = useMemo<SubagentRenderValue>(
    () => ({
      links: subagentLinks,
      renderChildTimeline: ({ events: childEvents, active: childActive, agentId: childId }) => (
        <EventTimeline
          compact
          events={childEvents}
          active={childActive}
          agentId={childId}
          onInspectChanges={onInspectChanges}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onOpenDocument={onOpenDocument}
          onDownloadFile={onDownloadFile}
          displayTime={displayTime}
        />
      ),
    }),
    [
      subagentLinks,
      onInspectChanges,
      onOpenWorkspaceFile,
      onOpenDocument,
      onDownloadFile,
      displayTime,
    ],
  );
  // 每个轮次的最新计划只决定运行行标题是否展示执行内容，不改计划卡与计划记录本身。
  const taskPlansByTurn = useMemo(() => {
    const latest = new Map<string, TaskPlan>();
    for (const [turnId, turnEntries] of entriesByTurn) {
      const plan = taskPlan(turnEntries);
      if (plan) latest.set(turnId, plan);
    }
    return latest;
  }, [entriesByTurn]);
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
      <OpenWorkspaceFile.Provider value={onOpenWorkspaceFile}>
        <InspectChanges.Provider value={onInspectChanges}>
          <SubagentRenderContext.Provider value={subagentContext}>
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
                <img
                  src={previewImage.src}
                  alt={previewImage.alt}
                  className="user-image-lightbox"
                />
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
                    />
                  ) : undefined;
                // 停止回执是系统状态；仅包含边界和通知的分组不冒充助手答复。
                const onlyStopped =
                  group.items.some(
                    (item) => item.kind === 'turn-end' && item.fact.type === 'turn.cancelled',
                  ) &&
                  group.items.every(
                    (item) =>
                      item.kind === 'turn-end' ||
                      item.kind === 'turn-start' ||
                      item.kind === 'notice',
                  );
                const hasAgentWork =
                  !onlyStopped &&
                  group.items.some((item) => item.kind !== 'user' && item.kind !== 'notice');
                return (
                  <AgentTurn
                    id={compact && group.items[0]?.kind === 'user' ? group.id : undefined}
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
                        const hasTurnEnd = group.items.some(
                          (section) =>
                            section.kind === 'turn-end' && section.turnId === item.turnId,
                        );
                        if (turn?.endedAt !== undefined) {
                          // 同组过程收进回执，用户输入之前的片段以原位置保留阅读上下文。
                          if (hasTurnEnd) return null;
                          const { rows } = readingWindow(item.items, false, turn.finalEffectId);
                          if (!rows.length) return null;
                          const body = (
                            <ProcessRows key={item.seq} items={rows} plans={plans} ended />
                          );
                          if (!item.activity) return body;
                          return (
                            <div key={item.seq} className="activity-stage">
                              <p className="activity-stage-title">{item.activity.name}</p>
                              {body}
                            </div>
                          );
                        }
                        // 阶段边界已由提交事实确定，渲染直接沿用，避免相同目标 ID 合并不同的进入记录。
                        const settled = Boolean(item.activity?.settled);
                        return (
                          <LiveActivity
                            key={item.seq}
                            items={item.items}
                            activity={item.activity}
                            plan={taskPlansByTurn.get(item.turnId)}
                            settled={settled}
                            current={!settled && group === currentGroup && item === last}
                            active={active}
                            turnStartedAt={turn?.startedAt}
                            finalEffectId={turn?.finalEffectId}
                            agentId={agentId}
                            progress={progress}
                            plans={plans}
                            cancelling={Boolean(cancellingTurnId)}
                            paused={executionPaused}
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
                        const outcome =
                          item.fact.type === 'turn.completed'
                            ? 'completed'
                            : failed
                              ? 'failed'
                              : 'cancelled';
                        const turnEntries = entriesByTurn.get(item.turnId) ?? [];
                        const answer = turn?.answer ?? '任务已完成。';
                        if (compact && turn) {
                          return (
                            <CompactTurnOutcome
                              key={item.seq}
                              outcome={outcome}
                              turn={turn}
                              entries={turnEntries}
                              records={recordsByTurn.get(item.turnId) ?? []}
                              plans={plans}
                              answer={answer}
                              errorMessage={errorMessage}
                              cancelReason={cancelReason}
                              onOpenDocument={onOpenDocument}
                              onDownloadFile={onDownloadFile}
                            />
                          );
                        }
                        const stats = turn && (
                          <TurnStats
                            compact={compact}
                            onInspectActivity={onInspectActivity}
                            outcome={outcome}
                            turn={turn}
                            entries={turnEntries}
                          />
                        );
                        // 非精简模式保留完整审计布局。
                        return (
                          <div key={item.seq} className="turn-outcome">
                            {item.fact.type === 'turn.completed' ? (
                              <FinalAnswer
                                text={answer}
                                onOpenDocument={onOpenDocument}
                                onDownloadFile={onDownloadFile}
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
                      if (isDelegateEntry(entry))
                        return <SubagentGroup key={item.seq} entries={[entry]} />;
                      return (
                        <div className="timeline-operation" key={item.seq}>
                          <OperationCard entry={entry} />
                        </div>
                      );
                    })}
                    {/* 运行中的声明在本轮末尾原地更新，终态通过独立计划行回看最后一次声明。 */}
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
          </SubagentRenderContext.Provider>
        </InspectChanges.Provider>
      </OpenWorkspaceFile.Provider>
    </TimelineClock.Provider>
  );
}

/** 过程行复用工具组、声明与人工记录组件；已结束过程直展调用明细，避免点击两次折叠。 */
function ProcessRows({
  items,
  plans,
  ended,
  flat = false,
  content = 'all',
}: {
  items: readonly ActivityItem[];
  plans: Map<string, PlanRecord>;
  ended: boolean;
  flat?: boolean;
  content?: 'all' | 'feedback' | 'operations';
}) {
  const rows: ReactNode[] = [];
  let feedback: ReactNode[] = [];
  let calls: EffectEntry[] = [];
  let delegates: EffectEntry[] = [];
  function flushDelegates() {
    rows.push(...feedback);
    feedback = [];
    const first = delegates[0];
    if (!first) return;
    rows.push(<SubagentGroup key={`sub-${first.effectId}`} entries={delegates} />);
    delegates = [];
  }
  function flushCalls() {
    // 正文只调整阅读投影，不成为工具边界；真实交互和异常仍在原位置截断分组。
    rows.push(...feedback);
    feedback = [];
    const first = calls[0];
    if (!first) {
      flushDelegates();
      return;
    }
    // 工具执行区直接渲染可就地展开的 OperationCard，单条点开即看参数与输出，不跳离当前对话。
    const group = (
      <ActivityGroup
        key={first.effectId}
        entries={calls}
        flat={flat}
        renderEntry={(entry) => {
          const plan = plans.get(entry.effectId);
          return plan ? (
            <PlanEventRow key={entry.effectId} record={plan} ended={ended} />
          ) : (
            <OperationCard key={entry.effectId} entry={entry} />
          );
        }}
      />
    );
    rows.push(
      flat ? (
        <ScrollArea key={first.effectId} className="conversation-tool-scroll" aria-label="工具操作">
          {group}
        </ScrollArea>
      ) : (
        group
      ),
    );
    calls = [];
    flushDelegates();
  }
  for (const item of items) {
    const ordinaryFeedback =
      item.kind === 'effect' && item.entry.effectType === 'INFER' && !item.entry.reviewCandidate;
    if (ordinaryFeedback) {
      if (content !== 'operations' && publicProgress(item.entry)) {
        feedback.push(
          <ProgressParagraph
            key={item.entry.effectId}
            text={publicProgress(item.entry)}
            effectId={item.entry.effectId}
          />,
        );
      }
      continue;
    }
    if (content === 'feedback') {
      flushCalls();
      continue;
    }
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
    // 已回答的询问与已授权的命令按原序留在过程里；待处理的记录由时间线在行外单独呈现。
    if (isHumanInteraction(entry) || entry.humanRequest) {
      flushCalls();
      rows.push(
        <HumanRecord key={entry.effectId} entry={entry} command={!isHumanInteraction(entry)} />,
      );
      continue;
    }
    if (entry.effectType !== 'INFER') {
      if (isDelegateEntry(entry)) {
        if (calls.length > 0) flushCalls();
        delegates.push(entry);
      } else {
        if (delegates.length > 0) flushDelegates();
        calls.push(...expandBatchEntry(entry));
      }
      continue;
    }
    flushCalls();
    rows.push(
      entry.reviewCandidate ? (
        <Trace density="compact" key={entry.effectId}>
          <TraceCollapsible>
            <TraceCollapsibleTrigger>
              <TraceLine>
                <TraceTitle>复核前候选答复</TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <ProgressParagraph text={publicProgress(entry)} effectId={entry.effectId} />
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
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

/** 运行中的工具波只夹在已出现的说明之后。首次说明之前统一收进「工作中」，失败或结果未知也不改变归属。终态过程不走这里。 */
function liveToolWaves(segments: readonly ReadingSegment[]): ReadingSegment[] {
  return segments.filter((segment, index) => {
    if (segment.kind !== 'tools') return true;
    if (segment.entries.some(isDelegateEntry)) return true;
    return segments.slice(0, index).some((item) => item.kind === 'prose');
  });
}

/** 运行中的「工作中」固定在执行区最上。只有开头没收进主列的工具，或还没有任何工具时才可点开。 */
function LiveWorkTime({
  startedAt,
  concealed,
  hasTools,
}: {
  startedAt: number;
  concealed: readonly ReadingSegment[];
  hasTools: boolean;
}) {
  const [open, setOpen] = useState(false);
  const title = (
    <TraceLine>
      <TraceTitle>
        工作中 <TimelineDuration startedAt={startedAt} />
      </TraceTitle>
    </TraceLine>
  );
  // 工具已经跟在说明后面时，点开没有新内容，不再展开占位句。
  if (concealed.length === 0 && hasTools) {
    return (
      <Trace density="compact" className="activity-elapsed">
        {title}
      </Trace>
    );
  }
  return (
    <Trace density="compact" className="activity-elapsed">
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger className="activity-elapsed-trigger">
          {title}
        </TraceCollapsibleTrigger>
        {open && (
          <TraceCollapsibleContent>
            {concealed.length > 0 ? (
              concealed.map((segment) => (
                <ToolWave key={segment.entries[0]!.effectId} entries={segment.entries} />
              ))
            ) : (
              <p className="activity-elapsed-empty">当前没有任何记录</p>
            )}
          </TraceCollapsibleContent>
        )}
      </TraceCollapsible>
    </Trace>
  );
}

/** 工具操作数按展开后的调用计，批次按子项数；推理与计划声明不是操作，不参与计数。 */
function operationCalls(items: readonly ActivityItem[]): EffectEntry[] {
  return items.flatMap((item) =>
    item.kind === 'effect' && item.entry.effectType !== 'INFER' && !isPlanDeclaration(item.entry)
      ? expandBatchEntry(item.entry)
      : [],
  );
}

/** 为已结束的执行过程生成语义化标题，避免只有机械的计数。 */
function processActivityTitle(items: readonly ActivityItem[]): string {
  const calls = operationCalls(items);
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

/** 计划轮次的行内标题只给当前操作和短目标：文件取文件名，命令取可执行名，不出现绝对路径。 */
function shortLiveAction(entry: EffectEntry): string {
  const display = operationDisplay(entry);
  if (entry.effect?.type === 'CALL_BATCH') {
    return `${display.title} ${entry.effect.calls.length} 项`;
  }
  if (display.title === '执行命令') {
    const head = display.primary.split(/\s+/)[0]?.split(/[\\/]/).at(-1);
    return head ? `执行命令 ${head}` : '执行命令';
  }
  const verbs: Record<string, string> = {
    读取文件: '读取',
    编辑文件: '编辑',
    写入文件: '写入',
    浏览目录: '浏览',
    搜索内容: '搜索',
    查找文件: '查找',
  };
  const verb = verbs[display.title];
  if (verb) return display.primary ? `${verb} ${display.primary}` : verb;
  return display.primary ? `${display.title} ${display.primary}` : display.title;
}

/** 推理等待、思考和生成是阶段文案，只出现在正文最后一行。 */
const INFERENCE_PHASES = new Set(['等待模型响应…', '正在思考…', '正在生成回复']);

function effectItems(entries: readonly EffectEntry[]): ActivityItem[] {
  return entries.map((entry) => ({
    kind: 'effect',
    seq: entry.endSeq ?? 0,
    turnId: entry.turnId,
    entry,
  }));
}

const WAVE_PHRASES: readonly { ids: readonly string[]; phrase: string }[] = [
  { ids: ['read', 'list', 'glob', 'grep', 'search', 'read-resource'], phrase: '查看文件' },
  { ids: ['shell'], phrase: '执行命令' },
  { ids: ['edit', 'write'], phrase: '修改文件' },
];

function waveCalls(entries: readonly EffectEntry[]): EffectEntry[] {
  return entries.flatMap((entry) =>
    isHumanInteraction(entry) || entry.humanRequest ? [entry] : expandBatchEntry(entry),
  );
}

/** 标题只概括调用意图，不能把失败或未知结果写成成功；状态由需关注文案独立表达。 */
function waveLabel(entries: readonly EffectEntry[]): string {
  const phrases: string[] = [];
  for (const entry of waveCalls(entries)) {
    if (isHumanInteraction(entry) || entry.humanRequest) {
      if (!phrases.includes('交互')) phrases.push('交互');
      continue;
    }
    const capabilityId = entry.effect?.type === 'CALL' ? entry.effect.target.capabilityId : '';
    const phrase =
      WAVE_PHRASES.find((item) => item.ids.includes(capabilityId))?.phrase ??
      operationDisplay(entry).title;
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
  }
  return phrases.join('，') || '操作';
}

/** 连续工具先收成一句 Trace；点开后是既有工具行，不再另做一套短行按钮。 */
function ToolWave({ entries }: { entries: readonly EffectEntry[] }) {
  const [open, setOpen] = useState(false);
  const attention = processAttentionLabel(effectItems(entries));
  const calls = waveCalls(entries);
  return (
    <Trace density="compact" className="activity-wave">
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger className="activity-wave-trigger">
          <TraceLine status={attention ? 'warning' : undefined}>
            <TraceTitle>{waveLabel(entries)}</TraceTitle>
            {attention && <TraceDescription data-tone="error">{attention}</TraceDescription>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        {open && (
          <TraceCollapsibleContent>
            {/* 工具波与历史明细共用限高视口，标题留在外侧；异常行仍按事实顺序可查。 */}
            <ScrollArea className="conversation-tool-scroll" aria-label="工具操作">
              {calls.map((entry) =>
                isHumanInteraction(entry) || entry.humanRequest ? (
                  <HumanRecord
                    key={entry.effectId}
                    entry={entry}
                    command={!isHumanInteraction(entry)}
                  />
                ) : isDelegateEntry(entry) ? (
                  <SubagentGroup key={entry.effectId} entries={[entry]} />
                ) : (
                  <OperationCard key={entry.effectId} entry={entry} />
                ),
              )}
            </ScrollArea>
          </TraceCollapsibleContent>
        )}
      </TraceCollapsible>
    </Trace>
  );
}

/**
 * 运行中按发生顺序阅读：一段说明、一波折叠工具、再一段说明，状态只留在最后。
 * 正在执行的工具不进入折叠行，只出现在底部状态。非当前片段仍整段收起。
 */
function LiveActivity({
  items,
  plan,
  activity,
  settled = false,
  current,
  active,
  turnStartedAt,
  finalEffectId,
  agentId,
  progress,
  plans,
  cancelling,
  paused,
}: {
  items: readonly ActivityItem[];
  activity?: ActivityStage;
  plan?: TaskPlan;
  settled?: boolean;
  current: boolean;
  active: boolean;
  turnStartedAt?: number;
  finalEffectId?: string;
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  plans: Map<string, PlanRecord>;
  cancelling: boolean;
  paused: boolean;
}) {
  const live = !settled && current && active;
  const stage = useExecutionStage({
    entries: items.flatMap((item) => (item.kind === 'effect' ? [item.entry] : [])),
    agentId,
    progress,
    cancelling,
    paused,
    compact: true,
  });
  const { rows } = useMemo(
    () => readingWindow(items, live, finalEffectId),
    [items, live, finalEffectId],
  );
  const [open, setOpen] = useState(false);
  // 流式正文与已提交说明在当前目标下阅读，工具展开不会重复挂载同一段正文。
  const streaming =
    live &&
    stage.current?.effectType === 'INFER' &&
    !stage.current.end &&
    Boolean(stage.frame?.content.trim());
  const latest = rows.at(-1);
  const bodyRows =
    streaming && latest?.kind === 'effect' && latest.entry === stage.current
      ? rows.slice(0, -1)
      : rows;
  // 运行行标题只表达进度，不承接模型推理正文：
  // 紧急状态 > task 声明 > plan 当前步骤的执行内容 > 默认状态。
  // 模型原话在独立正文区阅读，避免上一句话替代活动状态。
  const urgentStatus =
    cancelling || paused || stage.frame?.phase === 'interrupted' || Boolean(stage.compaction);
  // 计划的执行内容只在轮次仍在进行、且当前确实在跑工具时出现；思考与等待仍给默认状态。
  const planActive = Boolean(plan && plan.steps.some((step) => step.status !== 'completed'));
  const planAction =
    live &&
    planActive &&
    stage.current &&
    !stage.current.end &&
    stage.current.effectType !== 'INFER' &&
    !isPlanDeclaration(stage.current) &&
    !isActivityDeclaration(stage.current)
      ? shortLiveAction(stage.current)
      : undefined;
  const taskTitle = activity ? activity.status || activity.name : undefined;
  // 默认状态只给通用阶段：有具体工具时用「进行中 · 执行命令」这类短语，不携带目标、参数或路径；
  // 批量只读保留批次与项数，因为它只表达规模，不泄露具体文件。
  const genericTitle =
    stage.current && stage.current.effectType !== 'INFER' && stage.action
      ? stage.current.effect?.type === 'CALL_BATCH'
        ? stage.text
        : `${stage.state?.label ?? '进行中'} · ${stage.action.title}`
      : stage.text;
  // 有目标时标题保持目标；没有目标但已有工具时，标题只提供展开入口，避免和阶段行重复。
  const phase =
    live &&
    !urgentStatus &&
    stage.current?.effectType === 'INFER' &&
    !stage.current.end &&
    INFERENCE_PHASES.has(stage.text)
      ? stage.text
      : undefined;
  const fallbackTitle = live ? genericTitle : processActivityTitle(rows);
  const title =
    settled && activity
      ? activity.name
      : live && urgentStatus
        ? stage.text
        : taskTitle || planAction || fallbackTitle;
  const attention = useMemo(() => processAttentionLabel(rows), [rows]);
  // 工具推进用标题扫光；推理阶段改由下方阶段行扫光。异常、停止和暂停仍用静态图标。
  const advancing =
    live &&
    stage.tone === 'is-active' &&
    !paused &&
    !cancelling &&
    stage.frame?.phase !== 'interrupted' &&
    (!stage.compaction || stage.compaction.waiting);
  const activityStartedAt = useMemo(() => {
    if (activity?.startedAt !== undefined) return activity.startedAt;
    for (const item of items) {
      if (item.kind !== 'effect') continue;
      const start = item.entry.startedAt ?? item.entry.createdAt;
      if (start !== undefined) return start;
    }
    return undefined;
  }, [activity?.startedAt, items]);
  const settledDuration =
    settled && activity?.startedAt !== undefined && activity?.endedAt !== undefined
      ? durationText(Math.max(0, activity.endedAt - activity.startedAt))
      : undefined;
  // 计时属于整轮，不跟随当前步骤。步骤结束到下一步开始的空隙里，这一行仍在。
  const elapsed = live ? (turnStartedAt ?? activityStartedAt) : undefined;

  const headerRunning = advancing && !phase;
  if (live) {
    const omit = new Set<string>();
    if (
      stage.current &&
      !stage.current.end &&
      stage.current.effectType !== 'INFER' &&
      !isDelegateEntry(stage.current)
    ) {
      omit.add(stage.current.effectId);
    }
    const allSegments = readingSegments(bodyRows, { omitEffectIds: omit });
    const segments = liveToolWaves(allSegments);
    const concealed = allSegments.filter(
      (segment) => segment.kind === 'tools' && !segments.includes(segment),
    );
    const hasTools = allSegments.some((segment) => segment.kind === 'tools');
    const toolStatus =
      stage.current &&
      !stage.current.end &&
      stage.current.effectType !== 'INFER' &&
      !isPlanDeclaration(stage.current) &&
      !isActivityDeclaration(stage.current)
        ? isDelegateEntry(stage.current)
          ? '正在等待子 Agent 返回结果'
          : genericTitle
        : undefined;
    return (
      <Trace density="compact" className="activity-live">
        {elapsed !== undefined && (
          <LiveWorkTime startedAt={elapsed} concealed={concealed} hasTools={hasTools} />
        )}
        {activity?.summary && <p className="activity-notice">{activity.summary}</p>}
        {segments.map((segment) =>
          segment.kind === 'prose' ? (
            <div className="activity-public-feedback" key={segment.entries[0]!.effectId}>
              {segment.entries.map((entry) => (
                <ProgressParagraph
                  key={entry.effectId}
                  text={publicProgress(entry)}
                  effectId={entry.effectId}
                />
              ))}
            </div>
          ) : segment.entries.every(isDelegateEntry) ? (
            <SubagentGroup key={segment.entries[0]!.effectId} entries={segment.entries} />
          ) : segment.entries.some(isDelegateEntry) ? (
            <div className="activity-mixed-segment" key={segment.entries[0]!.effectId}>
              {(() => {
                const chunks: Array<{ delegate: boolean; entries: EffectEntry[] }> = [];
                for (const item of segment.entries) {
                  const isDel = isDelegateEntry(item);
                  const lastChunk = chunks.at(-1);
                  if (lastChunk && lastChunk.delegate === isDel) {
                    lastChunk.entries.push(item);
                  } else {
                    chunks.push({ delegate: isDel, entries: [item] });
                  }
                }
                return chunks.map((chunk) =>
                  chunk.delegate ? (
                    <SubagentGroup key={chunk.entries[0]!.effectId} entries={chunk.entries} />
                  ) : (
                    <ToolWave key={chunk.entries[0]!.effectId} entries={chunk.entries} />
                  ),
                );
              })()}
            </div>
          ) : (
            <ToolWave key={segment.entries[0]!.effectId} entries={segment.entries} />
          ),
        )}
        {streaming && stage.frame && stage.current && (
          <div className="activity-public-feedback">
            <ProgressParagraph
              text={stage.frame.content}
              effectId={stage.current.effectId}
              preview={previewState(stage.frame)}
              streaming={stage.frame.phase === 'generating'}
            />
          </div>
        )}
        {phase && (
          <div className="activity-phase" role="status">
            <TraceLine status={advancing ? 'running' : undefined}>
              <TraceTitle>{phase}</TraceTitle>
            </TraceLine>
          </div>
        )}
        {!phase && (
          <div className="activity-status" role="status">
            <TraceLine status={!urgentStatus && advancing ? 'running' : undefined}>
              {stage.tone === 'is-error' && (
                <TraceIcon>
                  <Icon name="alert" size="sm" />
                </TraceIcon>
              )}
              <TraceTitle>{urgentStatus ? stage.text : (toolStatus ?? stage.text)}</TraceTitle>
            </TraceLine>
          </div>
        )}
      </Trace>
    );
  }
  return (
    <Trace density="compact" className="activity-live">
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        {title !== undefined && (
          <TraceCollapsibleTrigger>
            <TraceLine status={attention ? 'warning' : headerRunning ? 'running' : undefined}>
              {(stage.tone === 'is-error' || attention) && (
                <TraceIcon>
                  <Icon name="alert" size="sm" />
                </TraceIcon>
              )}
              <TraceTitle title={title}>{title}</TraceTitle>
              {attention && <TraceDescription data-tone="error">{attention}</TraceDescription>}
              {(settledDuration !== undefined || (elapsed !== undefined && !phase)) && (
                <TraceDescription className="activity-live-elapsed">
                  {settledDuration !== undefined ? (
                    <span className="elapsed-time">{settledDuration}</span>
                  ) : (
                    <TimelineDuration startedAt={elapsed!} />
                  )}
                </TraceDescription>
              )}
            </TraceLine>
          </TraceCollapsibleTrigger>
        )}
        {live && (
          <div className="activity-public-feedback">
            <ProcessRows items={bodyRows} plans={plans} ended={false} content="feedback" />
            {streaming && stage.frame && stage.current && (
              <ProgressParagraph
                text={stage.frame.content}
                effectId={stage.current.effectId}
                preview={previewState(stage.frame)}
                streaming={stage.frame.phase === 'generating'}
              />
            )}
          </div>
        )}
        {phase && (
          <div className="activity-phase" role="status">
            <TraceLine status={advancing ? 'running' : undefined}>
              <TraceTitle>{phase}</TraceTitle>
              {elapsed !== undefined && (
                <TraceDescription className="activity-live-elapsed">
                  <TimelineDuration startedAt={elapsed} />
                </TraceDescription>
              )}
            </TraceLine>
          </div>
        )}
        <TraceCollapsibleContent>
          {activity?.summary && <p className="activity-notice">{activity.summary}</p>}
          <ProcessRows
            items={bodyRows}
            plans={plans}
            ended={settled}
            flat
            content={live ? 'operations' : 'all'}
          />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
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
        ) : isDelegateEntry(item.entry) ? (
          <SubagentGroup key={item.seq} entries={[item.entry]} />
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
  // 空闲态保持固定图标按钮尺寸；出现反馈文案时切换为 xs 自适应宽度，避免文字溢出遮挡相邻操作按钮。
  const hasFeedback = status !== 'idle';
  const tip =
    status === 'copied' ? '已复制' : status === 'error' ? '复制失败，点击重试' : `复制${label}`;
  return (
    <MessageAction
      size={hasFeedback ? 'xs' : 'icon-sm'}
      className="message-copy"
      data-status={status}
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
  );
}

/** 终态操作栏：统一提供复制、赞/踩反馈与完成时间，成功与异常共享同一收尾节奏。 */
function OutcomeActions({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null);
  const toggle = (value: 'up' | 'down') =>
    setFeedback((current) => (current === value ? null : value));
  return (
    <MessageActions className="turn-outcome-action-row">
      <CopyMessageButton text={text} label={label} />
      <MessageAction
        size="icon-sm"
        className="turn-outcome-feedback"
        tooltip="有帮助"
        aria-label="有帮助"
        aria-pressed={feedback === 'up'}
        onClick={() => toggle('up')}
      >
        <Icon name="thumbs-up" size="sm" />
      </MessageAction>
      <MessageAction
        size="icon-sm"
        className="turn-outcome-feedback"
        tooltip="需改进"
        aria-label="需改进"
        aria-pressed={feedback === 'down'}
        onClick={() => toggle('down')}
      >
        <Icon name="thumbs-down" size="sm" />
      </MessageAction>
    </MessageActions>
  );
}

/** 终态操作只收工具调用；说明、计划和人工交互各自有入口，不混进这一份清单。 */
function outcomeToolItems(items: readonly ActivityItem[]): ActivityItem[] {
  return items.filter((item) => {
    if (item.kind !== 'effect') return false;
    const entry = item.entry;
    if (entry.effectType === 'INFER') return false;
    if (isPlanDeclaration(entry) || isActivityDeclaration(entry)) return false;
    if (isHumanInteraction(entry) || entry.humanRequest) return false;
    return true;
  });
}

/** 终态过程按说明和工具的发生顺序展开，正式答复不重复放进这段过程。 */
function ProcessNarrative({
  items,
  omitEffectId,
}: {
  items: readonly ActivityItem[];
  omitEffectId?: string;
}) {
  const segments = readingSegments(
    items,
    omitEffectId ? { omitEffectIds: new Set([omitEffectId]) } : undefined,
  );
  return (
    <>
      {segments.map((segment) => {
        const key = segment.entries[0]!.effectId;
        if (segment.kind === 'prose') {
          return (
            <div className="activity-public-feedback" key={key}>
              {segment.entries.map((entry) => (
                <ProgressParagraph
                  key={entry.effectId}
                  text={publicProgress(entry)}
                  effectId={entry.effectId}
                />
              ))}
            </div>
          );
        }
        return <ToolWave key={key} entries={segment.entries} />;
      })}
    </>
  );
}

/** 简版对话统一终态：状态行在答复上方，点开的过程紧贴这一行。 */
function CompactTurnOutcome({
  outcome,
  turn,
  entries,
  records,
  plans,
  answer,
  errorMessage,
  cancelReason,
  onOpenDocument,
  onDownloadFile,
}: {
  outcome: 'completed' | 'failed' | 'cancelled';
  turn: TurnPresentation;
  entries: EffectEntry[];
  records: readonly TurnRecordSection[];
  plans: Map<string, PlanRecord>;
  answer: string;
  errorMessage: string;
  cancelReason?: string;
  onOpenDocument?(path: string): Promise<void>;
  onDownloadFile?(path: string): Promise<Blob>;
}) {
  const [openSection, setOpenSection] = useState<'interactions' | 'plan' | 'records' | null>(null);
  const toggleSection = (section: 'interactions' | 'plan' | 'records') =>
    setOpenSection((current) => (current === section ? null : section));

  const latestPlan = useMemo(() => {
    for (let index = entries.length - 1; index >= 0; index--) {
      const record = plans.get(entries[index]!.effectId);
      if (record)
        return record.kind === 'created' || record.kind === 'snapshot'
          ? record.versions.at(-1)!
          : record.plan;
    }
    return undefined;
  }, [entries, plans]);
  const planCompleted = latestPlan
    ? latestPlan.steps.filter((step) => step.status === 'completed').length
    : 0;
  const planTotal = latestPlan?.steps.length ?? 0;
  const humanEntries = useMemo(
    () => entries.filter((entry) => isHumanInteraction(entry) || Boolean(entry.humanRequest)),
    [entries],
  );
  // 结果未知只在失败或停止正文里提示。阶段声明不计入，摘要栏不标轮次状态。
  const unknownCount = useMemo(
    () =>
      entries.filter(
        (entry) => !isActivityDeclaration(entry) && entry.end?.type === 'effect.unknown',
      ).length,
    [entries],
  );
  const hasFileChanges = useMemo(() => taskChanges(entries).length > 0, [entries]);
  // 数字与展开区共用工具调用。说明、计划声明和人工交互不计入。
  const operationCount = useMemo(() => {
    let count = 0;
    for (const section of records) {
      const items = outcomeToolItems(section.kind === 'activity' ? section.items : [section]);
      for (const item of items) {
        if (item.kind !== 'effect') continue;
        const effect = item.entry.effect;
        const isStandaloneUnknown =
          section.kind === 'effect' && item.entry.end?.type === 'effect.unknown';
        count += effect?.type === 'CALL_BATCH' && !isStandaloneUnknown ? effect.calls.length : 1;
      }
    }
    return count;
  }, [records]);
  const hasRecords = records.length > 0;

  const pureQuestion =
    outcome === 'completed' &&
    !hasRecords &&
    !latestPlan &&
    humanEntries.length === 0 &&
    !hasFileChanges;

  const lastProse = useMemo(() => {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (
        entry.effectType === 'INFER' &&
        entry.effectId !== turn.finalEffectId &&
        !entry.reviewCandidate
      ) {
        const text = publicProgress(entry)?.trim();
        if (text) return text;
      }
    }
    return undefined;
  }, [entries, turn.finalEffectId]);

  const reasonText =
    outcome === 'failed'
      ? taskErrorMessage(errorMessage)
      : cancelReason && cancelReason !== 'aborted' && cancelReason !== 'user'
        ? `任务已停止：${cancelReason}`
        : '任务已停止。';

  const duration =
    turn.startedAt !== undefined && turn.endedAt !== undefined
      ? durationText(turn.endedAt - turn.startedAt)
      : undefined;
  // 状态打开交错过程。次数只留在无障碍名称里，摘要不另放操作芯片。
  const statusWord =
    outcome === 'failed' ? '已失败' : outcome === 'cancelled' ? '已停止' : '已完成';
  const workLabel = duration ? `${statusWord} ${duration}` : statusWord;
  const showSummary =
    humanEntries.length > 0 || operationCount > 0 || Boolean(latestPlan) || Boolean(duration);

  const copyText =
    outcome === 'completed' ? answer : [reasonText, lastProse].filter(Boolean).join('\n\n');

  // 终态正文与操作栏之间只展示已确认的文件，停止和失败也保留此前的写入。
  const changes = hasFileChanges && (
    <TaskInsights entries={entries} complete={turn.startedAt !== undefined} />
  );
  // 状态行在答复上方。点开的过程紧贴这一行，正式答复留在过程下面。
  const outcomeBody = (
    <div className="turn-outcome-body">
      {outcome === 'completed' ? (
        <FinalAnswer
          text={answer}
          onOpenDocument={onOpenDocument}
          onDownloadFile={onDownloadFile}
          results={changes}
          actions={<OutcomeActions text={copyText} label="答复" />}
        />
      ) : (
        <div className="turn-outcome-notice">
          {/* 先保留模型最后一句公开进展，再给失败或停止说明，阅读顺序与发生顺序一致。 */}
          {lastProse && <p className="turn-outcome-progress">{lastProse}</p>}
          <p className={`turn-outcome-reason ${outcome === 'failed' ? 'is-failed' : 'is-stopped'}`}>
            <Icon name={outcome === 'failed' ? 'alert' : 'stop'} size="sm" />
            <span>{reasonText}</span>
          </p>
          {unknownCount > 0 && !reasonText.includes('原操作是否生效') && (
            <p className="turn-outcome-unknown">
              执行过程中有 {unknownCount} 项操作的结果无法确认，原操作是否生效仍需核实。
            </p>
          )}
          {changes}
          <div className="turn-outcome-actions">
            <OutcomeActions text={copyText} label="结果" />
          </div>
        </div>
      )}
    </div>
  );
  return (
    <div className="turn-outcome turn-outcome-unified">
      {!pureQuestion && showSummary && (
        <div className="turn-outcome-summary">
          <div className="turn-outcome-bar">
            {operationCount > 0 ? (
              <button
                type="button"
                className="turn-outcome-chip turn-outcome-work"
                aria-expanded={openSection === 'records'}
                aria-label={`${workLabel}，查看 ${operationCount} 项操作`}
                onClick={() => toggleSection('records')}
              >
                <span>{workLabel}</span>
                <Icon name="chevron-right" size="xs" className="turn-outcome-chip-chevron" />
              </button>
            ) : (
              duration && (
                <span className="turn-outcome-duration">
                  {statusWord} {duration}
                </span>
              )
            )}
            {latestPlan && (
              <button
                type="button"
                className="turn-outcome-chip"
                aria-expanded={openSection === 'plan'}
                aria-label={`计划 ${latestPlan.title}，${planCompleted}/${planTotal}`}
                onClick={() => toggleSection('plan')}
              >
                {/* 不用前置图标：完成度由计数表达，标题文字与其它入口落在同一左边界。 */}
                <span>计划</span>
                <span>
                  {planCompleted}/{planTotal}
                </span>
                <Icon name="chevron-right" size="xs" className="turn-outcome-chip-chevron" />
              </button>
            )}
            {humanEntries.length > 0 && (
              <button
                type="button"
                className="turn-outcome-chip"
                aria-expanded={openSection === 'interactions'}
                onClick={() => toggleSection('interactions')}
              >
                <span>{humanEntries.length} 次交互</span>
                <Icon name="chevron-right" size="xs" className="turn-outcome-chip-chevron" />
              </button>
            )}
          </div>
          {openSection === 'interactions' && (
            <div className="turn-outcome-drawer">
              {humanEntries.map((entry) => (
                <HumanRecord
                  key={entry.effectId}
                  entry={entry}
                  command={!isHumanInteraction(entry)}
                />
              ))}
            </div>
          )}

          {openSection === 'plan' && latestPlan && (
            <div className="turn-outcome-drawer">
              {/* 终态只套外框，标题、完成数、步骤和说明都走 Plan，避免再做一套折叠。 */}
              <Plan
                className="turn-outcome-plan"
                title={latestPlan.title}
                explanation={latestPlan.explanation}
                defaultOpen
                executionStopped
                steps={latestPlan.steps.map((step, index) => ({
                  id: `${index}`,
                  text: step.text,
                  status: step.status === 'in_progress' ? 'running' : step.status,
                }))}
              />
            </div>
          )}

          {openSection === 'records' && (
            <div className="turn-outcome-drawer">
              <div className="execution-record-sections">
                {(() => {
                  // 只合并同一次进入目标的标题，A → B → A 仍须显示三次标题。
                  const titledActivities = new Set<number>();
                  return records.map((section) => {
                    const source = section.kind === 'activity' ? section.items : [section];
                    const narrative = readingSegments(
                      source,
                      turn.finalEffectId
                        ? { omitEffectIds: new Set([turn.finalEffectId]) }
                        : undefined,
                    );
                    if (!narrative.length) return null;
                    const body = (
                      <ProcessNarrative
                        key={section.seq}
                        items={source}
                        omitEffectId={turn.finalEffectId}
                      />
                    );
                    if (section.kind === 'effect') return body;
                    const activity = section.activity;
                    if (!activity || titledActivities.has(activity.seq)) return body;
                    titledActivities.add(activity.seq);
                    return (
                      <div key={section.seq} className="activity-stage">
                        <p className="activity-stage-title">{activity.name}</p>
                        {body}
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          )}
        </div>
      )}
      {outcomeBody}
    </div>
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
      entry.effectType !== 'INFER' &&
      !isActivityDeclaration(entry) &&
      ['error', 'warning'].includes(operationState(entry).tone),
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
  const complete = plan.steps.every((step) => step.status === 'completed');
  const label =
    kind === 'revised'
      ? '已调整计划'
      : kind === 'snapshot'
        ? '已加载计划声明'
        : complete
          ? '计划已完成'
          : '已创建计划';
  return (
    <div className="plan-event" aria-label="计划事件">
      <Plan
        title={`${label} · ${declaration.title}`}
        explanation={plan.explanation}
        defaultOpen={!ended && !complete}
        executionStopped={ended}
        steps={plan.steps.map((step, index) => ({
          id: `${index}`,
          text: step.text,
          status: step.status === 'in_progress' ? 'running' : step.status,
        }))}
      >
        {kind === 'snapshot' && <p>创建及更早的声明尚未加载。</p>}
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
    </div>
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

/** 整条执行流只有一个当前状态；底部状态行与运行中的进展行共用同一份文案来源。 */
function useExecutionStage({
  entries,
  agentId,
  progress,
  cancelling,
  paused,
  compact,
}: {
  compact: boolean;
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
  const compaction = current?.effectType === 'INFER' ? contextStatus(current) : undefined;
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
  // 停止与暂停优先于一切阶段；压缩只在未中断时接管文案，中断后交还推理状态。
  const text = cancelling
    ? '正在等待停止确认…'
    : paused
      ? '执行已暂停，等待处理'
      : compaction && frame?.phase !== 'interrupted'
        ? compaction.label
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
  return { current, state, frame, compaction, action, target, text, tone, diagnostic };
}

/** 完整视图底部只保留一条状态；等待卡片已表达暂停时不重复显示。 */
function ExecutionStatus({
  entries,
  agentId,
  progress,
  cancelling,
  paused,
  compact = false,
}: {
  compact?: boolean;
  entries: EffectEntry[];
  agentId?: string;
  progress?: Record<string, Snapshot<InferenceProgress>>;
  cancelling: boolean;
  paused: boolean;
}) {
  const stage = useExecutionStage({ entries, agentId, progress, cancelling, paused, compact });
  const { current, state, frame, compaction, action } = stage;
  if (compaction && current && frame?.phase !== 'interrupted') {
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
  const shimmering =
    stage.tone === 'is-active' && !paused && !cancelling && frame?.phase !== 'interrupted';
  return (
    <div className={`execution-stage-footer ${stage.tone}`} role="status">
      {!shimmering && <Icon name={stage.tone === 'is-active' ? 'spark' : 'alert'} size="sm" />}
      <span title={stage.text} className={shimmering ? 'ui-shimmer-text' : undefined}>
        {stage.text}
      </span>
      {(action || current?.effectType === 'INFER') &&
        current?.startedAt !== undefined &&
        !current.end &&
        !current.suspendedReason &&
        !cancelling &&
        !paused && (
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
  const openWorkspaceFile = useContext(OpenWorkspaceFile);
  const display = operationDisplay(entry);
  const status = operationState(entry);
  const cmd = commandResult(entry);
  const hasCommandResult = Boolean(cmd);
  const isBatch = entry.effect?.type === 'CALL_BATCH';
  const rawLineDescription = compactPathLabel(display.primary, display.directory);
  const lineDescription = rawLineDescription
    ? rawLineDescription.replace(/\s+/g, ' ').trim()
    : undefined;
  const traceMeta = operationTraceMeta(entry);
  const fileTarget = (() => {
    if (entry.effect?.type !== 'CALL') return undefined;
    const capabilityId = entry.effect.target.capabilityId;
    if (capabilityId !== 'read' && capabilityId !== 'write' && capabilityId !== 'edit') {
      return undefined;
    }
    const input = record(entry.effect.input);
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    if (!path) return undefined;
    const endMeta =
      entry.end?.type === 'effect.completed' && entry.end.data.effectType === 'CALL'
        ? record(record(record(entry.end.data.result.value).metadata).read)
        : {};
    const startLine =
      typeof endMeta.startLine === 'number'
        ? endMeta.startLine
        : typeof input.offset === 'number'
          ? input.offset
          : undefined;
    const endLine = typeof endMeta.endLine === 'number' ? endMeta.endLine : undefined;
    return { path, startLine, endLine };
  })();
  const descriptionNode =
    openWorkspaceFile && fileTarget && lineDescription ? (
      <span
        role="button"
        tabIndex={0}
        className="ui-trace-file-pill"
        title={`在右侧打开 ${fileTarget.path}`}
        onClick={(event) => {
          event.stopPropagation();
          openWorkspaceFile(fileTarget.path, fileTarget.startLine, fileTarget.endLine);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            openWorkspaceFile(fileTarget.path, fileTarget.startLine, fileTarget.endLine);
          }
        }}
      >
        <Icon name="file-plain" size="xs" />
        <span>{lineDescription}</span>
      </span>
    ) : (
      lineDescription
    );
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
      description={descriptionNode}
      codeDescription={display.icon === 'terminal'}
      status={traceStatus(status.tone)}
      icon={
        status.tone === 'error' ? (
          <Icon name="alert" size="sm" />
        ) : status.tone === 'running' ? undefined : null
      }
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
      if (Array.isArray(delegated.results)) {
        const lines = delegated.results.map((item, idx) => {
          const r = record(item);
          const status = typeof r.status === 'string' ? r.status : 'unknown';
          const out =
            typeof r.output === 'string' && r.output
              ? r.output
              : typeof r.error === 'string'
                ? r.error
                : '';
          return `任务 #${idx + 1} (${status})${out ? `: ${out}` : ''}`;
        });
        return <OutputBlock text={lines.join('\n\n')} title={title} />;
      }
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
