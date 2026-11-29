import { memo, type ReactNode } from 'react';
import type { EffectEntry } from '../../lib/conversation';
import { operationCategory, operationState } from '../../lib/operation';
import { Icon, ActivityGroup as UIActivityGroup, ScrollArea } from '@archer/ui';
import { InvocationRow } from './InvocationRow';

/** 连续调用组保留事实顺序，异常与当前执行不被历史折叠吞掉；flat 模式用于已收进外层工作摘要的直展列表。 */
export const ActivityGroup = memo(function ActivityGroup({
  entries,
  flat = false,
  onInspect,
  renderEntry,
}: {
  entries: EffectEntry[];
  flat?: boolean;
  onInspect?(effectId: string): void;
  /** 对话流内优先使用可就地展开详情的行组件，避免点击跳转打断阅读。 */
  renderEntry?(entry: EffectEntry): ReactNode;
}) {
  const row = (entry: EffectEntry) =>
    renderEntry ? (
      renderEntry(entry)
    ) : (
      <InvocationRow
        key={entry.effectId}
        entry={entry}
        compact
        onSelect={onInspect ? () => onInspect(entry.effectId) : undefined}
      />
    );
  if (flat) {
    return (
      <div className="conversation-tool-group is-flat" aria-label="工具活动">
        {entries.map(row)}
      </div>
    );
  }
  const nodes: ReactNode[] = [];
  let folded: EffectEntry[] = [];
  const flush = () => {
    if (!folded.length) return;
    const group = folded;
    folded = [];
    // 单次调用直接展示为一行操作事实，避免再套一层「工具活动 · 1 次调用」。
    if (group.length === 1) {
      nodes.push(row(group[0]!));
      return;
    }
    // 分类计数只由已提交调用投影，帮助扫读；它不证明整轮完成或计划阶段。
    const counts = { read: 0, write: 0, command: 0, other: 0 };
    for (const entry of group) counts[operationCategory(entry)]++;
    // 批次的子项数来自固定的调用清单；一个批次仍只占一条执行记录。
    const batches = group.flatMap((entry) =>
      entry.effect?.type === 'CALL_BATCH' ? [entry.effect] : [],
    );
    const batchItems = batches.reduce((sum, batch) => sum + batch.calls.length, 0);
    const breakdown = [
      counts.read > 0 ? `读取 ${counts.read} 次` : '',
      counts.write > 0 ? `修改 ${counts.write} 次` : '',
      counts.command > 0 ? `执行 ${counts.command} 次` : '',
      batches.length > 0 ? `含 ${batches.length} 批 · ${batchItems} 项` : '',
      counts.other > 0 ? `其他 ${counts.other} 次` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    // 连续已结束调用折叠为一行；失败、未知与运行中调用留在原位，不被这一行吞并。
    nodes.push(
      <UIActivityGroup
        key={`fold-${group[0]!.effectId}`}
        title={`工具活动 · ${group.length} 次调用`}
        meta={breakdown}
        icon={<Icon name="terminal" size="sm" />}
      >
        <ScrollArea className="conversation-tool-scroll" aria-label="工具调用列表">
          {group.map(row)}
        </ScrollArea>
      </UIActivityGroup>,
    );
  };
  for (const entry of entries) {
    const visible = !entry.end || ['error', 'warning'].includes(operationState(entry).tone);
    if (visible) {
      flush();
      nodes.push(row(entry));
    } else folded.push(entry);
  }
  flush();
  return (
    <div
      className="conversation-tool-group ui-trace"
      data-slot="trace"
      data-density="compact"
      aria-label="工具活动"
    >
      {nodes}
    </div>
  );
});
