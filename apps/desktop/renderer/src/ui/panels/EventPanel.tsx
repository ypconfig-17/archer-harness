import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@archer/ui';
import { InvocationRow } from '../workspace/InvocationRow';
/** 检查面板的原始事件页签：把已提交事实翻译成中文摘要，原始 JSON 按需展开。 */
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AgentEvent, Snapshot } from '@archer/contracts';
import { eventNavigation, type EventFilter } from '../../lib/event-navigation';
import { turnNumber } from '../../lib/labels';
import { Icon } from '@archer/ui';
import { Button, SearchInput, NativeSelect, SegmentedControl, Tabs } from '@archer/ui';
import { buildItems } from '../../lib/conversation';
import { operationState, operationSummary } from '../../lib/operation';

type TimelineEvent = Snapshot<AgentEvent>;
const FILTERS: readonly { key: EventFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'tools', label: '工具' },
  { key: 'inference', label: '模型' },
  { key: 'failure', label: '失败' },
  { key: 'attention', label: '需关注' },
  { key: 'human', label: '人工' },
  { key: 'agent', label: '会话' },
];

/** 调用表仅聚合已提交事实；不改变执行状态，也不以临时流补造结果。 */
export function EventPanel({
  events,
  hasEarlier = false,
  selectedId,
  onSelect,
  visible = true,
}: {
  events: readonly TimelineEvent[];
  hasEarlier?: boolean;
  visible?: boolean;
  selectedId?: string;
  onSelect?(key: string | undefined): void;
}) {
  const [mode, setMode] = useState<'calls' | 'events'>('calls');
  const [query, setQuery] = useState('');
  const [callFilter, setCallFilter] = useState('all');
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [toolKey, setToolKey] = useState('');
  useEffect(() => {
    // 对话定位必须回到调用视图并重置筛选，不能被之前的事件视图或搜索条件遮挡。
    if (selectedId) {
      setMode('calls');
      setQuery('');
      setCallFilter('all');
    }
  }, [selectedId]);

  // 仅在对应视图激活时执行投影，避免隐藏标签页随流式事件重复计算。
  const calls = useMemo(
    () =>
      !visible || mode !== 'calls'
        ? []
        : buildItems(events).flatMap((item) =>
            item.kind === 'effect' &&
            (item.entry.effectType === 'CALL' || item.entry.effectType === 'INFER')
              ? [{ ...item, key: `${item.turnId}/${item.entry.effectId}` }]
              : [],
          ),
    [events, mode, visible],
  );
  const matchingCalls = useMemo(() => {
    if (!visible || mode !== 'calls') return [];
    const term = query.trim().toLowerCase();
    // 空搜索直接通过，不序列化包含完整模型请求的 Effect。
    return calls.filter((item) => {
      const state = operationState(item.entry);
      const summary = operationSummary(item.entry);
      return (
        (callFilter === 'all' ||
          (callFilter === 'failure' && state.tone === 'error') ||
          item.entry.effectType === callFilter) &&
        (!term ||
          `${summary.title} ${summary.target} ${JSON.stringify(item.entry.effect ?? {})}`
            .toLowerCase()
            .includes(term))
      );
    });
  }, [calls, callFilter, mode, query, visible]);

  const { rows: eventRows, groups: eventGroups } = useMemo(() => {
    if (!visible || mode !== 'events') return { rows: [], groups: [] };
    const term = query.toLowerCase();
    const matching = query
      ? events.filter((event) => JSON.stringify(event).toLowerCase().includes(term))
      : events;
    return eventNavigation(matching, eventFilter, toolKey);
  }, [events, eventFilter, mode, query, toolKey, visible]);

  // 视图切换、类型筛选、计数与搜索共用单行工具栏，减少顶部垂直占用；窄容器下自然换行。
  const rangeText =
    mode === 'calls'
      ? `${
          matchingCalls.length !== calls.length
            ? `${matchingCalls.length} / ${calls.length} 次调用`
            : `已加载 ${calls.length} 次调用`
        }${hasEarlier ? ' · 更早记录尚未加载' : ''}`
      : `已加载 ${events.length} 条记录${hasEarlier ? ' · 更早记录尚未加载' : ''}`;

  return (
    <div className="invocation-inspector">
      <div className="activity-heading event-view-toolbar invocation-toolbar">
        <SegmentedControl
          label="活动视图"
          className="invocation-filters"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'calls', label: '调用' },
            { value: 'events', label: '全部事件' },
          ]}
        />
        <span className="activity-toolbar-divider" aria-hidden="true" />
        {mode === 'calls' ? (
          <SegmentedControl
            label="筛选调用"
            className="invocation-filters"
            value={callFilter}
            onChange={setCallFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'INFER', label: '模型' },
              { value: 'CALL', label: '工具' },
              { value: 'failure', label: '失败' },
            ]}
          />
        ) : (
          <>
            <SegmentedControl
              label="筛选运行事件"
              className="invocation-filters"
              value={eventFilter}
              onChange={(value) => {
                setEventFilter(value);
                setToolKey('');
              }}
              options={FILTERS.map((item) => ({ value: item.key, label: item.label }))}
            />
            {eventFilter === 'tools' && (
              <label className="event-filter-select">
                <NativeSelect
                  aria-label="按具体工具筛选"
                  value={toolKey}
                  onChange={(event) => setToolKey(event.target.value)}
                >
                  <option value="">全部工具与能力</option>
                  {[
                    ...new Map(
                      eventRows
                        .filter((row) => row.toolKey)
                        .map((row) => [row.toolKey!, row.toolLabel!]),
                    ).entries(),
                  ].map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
          </>
        )}
        <div className="activity-toolbar-meta">
          <p className="event-range">{rangeText}</p>
          <SearchInput
            className="invocation-search"
            aria-label="搜索调用与事件"
            placeholder={mode === 'calls' ? '搜索名称、参数、模型…' : '搜索事件内容…'}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery('')}
          />
        </div>
      </div>
      <div role="region" aria-label="调用" hidden={mode !== 'calls'}>
        <InvocationPanel
          visible={visible && mode === 'calls'}
          events={events}
          calls={calls}
          matching={matchingCalls}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      </div>
      <div role="region" aria-label="全部事件" hidden={mode !== 'events'}>
        <EventFactsPanel
          visible={visible && mode === 'events'}
          eventCount={events.length}
          filter={eventFilter}
          rows={eventRows}
          groups={eventGroups}
        />
      </div>
    </div>
  );
}

type CallItem = ReturnType<typeof buildItems>[number] & {
  kind: 'effect';
  key: string;
};

const InvocationPanel = memo(
  function InvocationPanel({
    events,
    calls,
    matching,
    selectedId: controlledId,
    onSelect,
    visible,
  }: {
    events: readonly TimelineEvent[];
    calls: readonly CallItem[];
    matching: readonly CallItem[];
    visible: boolean;
    selectedId?: string;
    onSelect?(key: string | undefined): void;
  }) {
    const [localId, setLocalId] = useState<string>();
    const selectedId = onSelect ? controlledId : localId;
    const setSelectedId = onSelect ?? setLocalId;
    const [detail, setDetail] = useState<'input' | 'output' | 'facts'>('input');
    const detailId = useId();
    const list = useRef<HTMLDivElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const returnFocus = useRef<HTMLButtonElement | null>(null);
    // 选择绑定稳定调用身份；后台追加或筛选变化不会替用户选择另一条记录。
    const selected = calls.find((item) => item.key === selectedId);
    useEffect(() => {
      // 窄栏选中后列表隐藏，焦点随阅读对象迁移；宽屏仍可用箭头连续浏览。
      if (selected && list.current?.checkVisibility?.() === false) heading.current?.focus();
      if (!selectedId && returnFocus.current) {
        returnFocus.current.focus({ preventScroll: true });
        returnFocus.current = null;
      }
    }, [selected?.key, selectedId]);
    const selectedState = selected ? operationState(selected.entry) : undefined;
    const related = selected
      ? events.filter(
          (event) =>
            event.fact.scope === 'turn' &&
            event.fact.turnId === selected.turnId &&
            'effectId' in event.fact.event.data &&
            event.fact.event.data.effectId === selected.entry.effectId,
        )
      : [];
    if (!visible) return null;
    return (
      <div className="event-panel">
        <div className={`activity-browser${selected ? ' has-selection' : ''}`}>
          <div className="event-list invocation-list" ref={list}>
            <div className="invocation-row invocation-columns" aria-hidden="true">
              <span>时间</span>
              <span>类型</span>
              <span>名称 / 参数摘要</span>
              <span>状态</span>
              <span>耗时</span>
              <span>Token 入 / 出</span>
            </div>
            {matching.map((item, index) => {
              const { entry } = item;
              return (
                <InvocationRow
                  key={item.key}
                  entry={entry}
                  seq={item.seq}
                  selected={selectedId === item.key}
                  onSelect={() => setSelectedId(item.key)}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                    event.preventDefault();
                    const next = matching[index + (event.key === 'ArrowDown' ? 1 : -1)];
                    if (next) {
                      setSelectedId(next.key);
                      const sibling =
                        event.key === 'ArrowDown'
                          ? event.currentTarget.nextElementSibling
                          : event.currentTarget.previousElementSibling;
                      if (sibling instanceof HTMLButtonElement) sibling.focus();
                    }
                  }}
                />
              );
            })}
            {!matching.length && (
              <p className="event-empty">
                {calls.length ? '没有符合当前筛选的调用。' : '还没有已提交的调用。'}
              </p>
            )}
            {selectedId && !selected && (
              <p className="event-empty">所选调用尚未加载，请加载对应历史记录。</p>
            )}
          </div>
          {selected && selectedState && (
            <section className="activity-record-detail" aria-label="调用详情">
              <header>
                <div>
                  <h3 ref={heading} tabIndex={-1}>
                    {selected.entry.effectType === 'INFER'
                      ? '模型推理'
                      : operationSummary(selected.entry).title}
                  </h3>
                  <p className="event-range">
                    <span data-tone={selectedState.tone}>{selectedState.label}</span>
                    <span>
                      {' '}
                      · 任务 {turnNumber(selected.turnId)} · #{selected.seq}
                    </span>
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="关闭调用详情"
                  onClick={() => {
                    returnFocus.current =
                      list.current?.querySelector<HTMLButtonElement>(
                        'button[aria-pressed="true"]',
                      ) ?? null;
                    setSelectedId(undefined);
                  }}
                >
                  <Icon name="x" size="sm" />
                </Button>
              </header>
              <Tabs
                label="调用详情内容"
                value={detail}
                onChange={setDetail}
                tabIdPrefix={`${detailId}-tab`}
                panelIdPrefix={`${detailId}-panel`}
                items={[
                  { value: 'input', label: '输入' },
                  { value: 'output', label: '输出' },
                  { value: 'facts', label: '指标与事实' },
                ]}
              />
              {(['input', 'output', 'facts'] as const).map((tab) => (
                <div
                  key={tab}
                  role="tabpanel"
                  className="activity-detail-content"
                  id={`${detailId}-panel-${tab}`}
                  aria-labelledby={`${detailId}-tab-${tab}`}
                  hidden={detail !== tab}
                >
                  {tab === 'input' && (
                    <pre>
                      {JSON.stringify(
                        selected.entry.effectType === 'INFER'
                          ? (selected.entry.inferenceRequests?.map((request) => ({
                              requestId: request.requestId,
                              purpose: request.purpose,
                              request: request.request,
                            })) ?? '未加载实际请求快照')
                          : selected.entry.effect,
                        null,
                        2,
                      )}
                    </pre>
                  )}
                  {tab === 'output' && (
                    <pre>{JSON.stringify(selected.entry.end ?? '尚无已提交结果', null, 2)}</pre>
                  )}
                  {tab === 'facts' && <pre>{JSON.stringify(related, null, 2)}</pre>}
                </div>
              ))}
            </section>
          )}
        </div>
      </div>
    );
  },
  (previous, next) => {
    // 隐藏子视图保留 DOM 和选择状态，不随外层事件或搜索更新执行投影。
    if (!next.visible) return true;
    return (
      previous.visible === next.visible &&
      previous.events === next.events &&
      previous.calls === next.calls &&
      previous.matching === next.matching &&
      previous.selectedId === next.selectedId &&
      previous.onSelect === next.onSelect
    );
  },
);

type EventNavigationResult = ReturnType<typeof eventNavigation>;

const EventFactsPanel = memo(
  function EventFactsPanel({
    eventCount,
    filter,
    groups,
    visible,
  }: {
    eventCount: number;
    filter: EventFilter;
    rows: EventNavigationResult['rows'];
    groups: EventNavigationResult['groups'];
    visible: boolean;
  }) {
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const selected = groups
      .flatMap((group) => group.rows)
      .find((row) => row.event.id === selectedId);
    const sourceButton = useRef<HTMLButtonElement | null>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    useEffect(() => {
      // 只有主动选择对象才进入详情焦点；后台追加记录不抢走用户阅读位置。
      if (selectedId) heading.current?.focus({ preventScroll: true });
      else sourceButton.current?.focus({ preventScroll: true });
    }, [selectedId]);
    const renderRow = ({ event, view }: EventNavigationResult['rows'][number]) => (
      <Button
        variant="ghost"
        className="activity-record"
        key={event.id}
        aria-pressed={selectedId === event.id}
        aria-label={`查看${view.title}，记录 ${event.seq}`}
        onClick={(action) => {
          sourceButton.current = action.currentTarget;
          setSelectedId(event.id);
        }}
      >
        <span className={`event-dot is-${view.tone}`} aria-hidden="true" />
        <span className="activity-record-copy">
          <strong>{view.title}</strong>
          {view.summary && <small title={view.summary}>{view.summary}</small>}
        </span>
        <time title={new Date(event.ts).toLocaleString('zh-CN', { hour12: false })}>
          {new Date(event.ts).toLocaleTimeString('zh-CN', { hour12: false })}
        </time>
        <span className="event-seq">#{event.seq}</span>
        <Icon name="chevron-right" size="xs" />
      </Button>
    );
    if (!visible) return null;
    return (
      <div className="event-panel">
        <div className={`activity-browser${selected ? ' has-selection' : ''}`}>
          {groups.length === 0 ? (
            <p className="event-empty">
              {eventCount === 0 ? '还没有已提交的事件。' : '没有符合当前筛选的事件。'}
            </p>
          ) : (
            <div className="event-list">
              {groups.map((group, index) => (
                <Collapsible
                  className="event-batch"
                  key={`${filter}:${group.rows[0].event.seq}`}
                  defaultOpen={filter !== 'all' || index === groups.length - 1}
                >
                  <CollapsibleTrigger>
                    <Icon name="chevron-right" size="xs" />
                    <strong>{group.label}</strong>
                    <span>{group.rows.length} 条记录</span>
                    {group.status && <small>{group.status}</small>}
                  </CollapsibleTrigger>
                  <CollapsibleContent keepMounted>
                    {group.interactions.map((interaction) => (
                      <Collapsible
                        className="event-interaction"
                        key={`${filter}:${interaction.rows[0].event.seq}`}
                        defaultOpen={
                          filter === 'failure' || filter === 'human' || filter === 'attention'
                        }
                      >
                        <CollapsibleTrigger>
                          <Icon name="chevron-right" size="xs" />
                          <span className="event-interaction-label">
                            <strong>
                              {interaction.id === 'unlinked'
                                ? [...new Set(interaction.rows.map((row) => row.view.title))]
                                    .slice(0, 2)
                                    .join(' · ')
                                : interaction.title}
                            </strong>
                            {interaction.target && (
                              <span title={interaction.target}>{interaction.target}</span>
                            )}
                          </span>
                          <small>{interaction.state}</small>
                          <span>{interaction.rows.length} 条</span>
                        </CollapsibleTrigger>
                        <CollapsibleContent keepMounted>
                          {interaction.rows.map(renderRow)}
                        </CollapsibleContent>
                      </Collapsible>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              ))}
            </div>
          )}
          {selected && (
            <section className="activity-record-detail" aria-label="活动详情">
              <header>
                <h3 ref={heading} tabIndex={-1}>
                  {selected.view.title}
                </h3>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="关闭活动详情"
                  onClick={() => {
                    setSelectedId(null);
                  }}
                >
                  <Icon name="x" size="sm" />
                </Button>
              </header>
              <EventRecordDetail row={selected} />
            </section>
          )}
        </div>
      </div>
    );
  },
  (previous, next) => {
    // 隐藏子视图保留 DOM 和选择状态，不随外层事件或搜索更新执行投影。
    if (!next.visible) return true;
    return (
      previous.visible === next.visible &&
      previous.eventCount === next.eventCount &&
      previous.filter === next.filter &&
      previous.rows === next.rows &&
      previous.groups === next.groups
    );
  },
);

/** 详情只投影选中事实；参数、结果与原始记录保持原文，不推断调用是否成功。 */
export function EventRecordDetail({
  row,
}: {
  row: ReturnType<typeof eventNavigation>['rows'][number];
}) {
  const { event, view } = row;
  return (
    <div className="event-body">
      <p className="event-range">
        记录 #{event.seq} · {new Date(event.ts).toLocaleString('zh-CN', { hour12: false })}
        {event.fact.scope === 'turn' ? ` · 任务 ${turnNumber(event.fact.turnId)}` : ' · 会话记录'}
      </p>
      {view.summary && <p>{view.summary}</p>}
      {view.fields.length > 0 && (
        <dl className="event-fields">
          {view.fields.map((field, index) => (
            <div key={`${field.label}:${index}`}>
              <dt>{field.label}</dt>
              <dd className={field.mono ? 'is-mono' : undefined}>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <Collapsible className="event-raw">
        <CollapsibleTrigger>
          <Icon name="chevron-right" size="xs" />
          原始 JSON
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted>
          <pre>{JSON.stringify(event, null, 2)}</pre>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
