import { Plan } from '@archer/ui';
import { useMemo } from 'react';
import { buildItems, type TimelineEvent } from '../../lib/conversation';
import { taskPlan } from '../../lib/task-insights';

/**
 * 只读取当前轮已提交声明，不从上一轮猜测计划继承。
 * 运行中的计划直接复用共享 Plan 折叠行：折叠时标题预览当前步骤，展开后只滚动步骤列表。
 * 全部步骤完成即收起当前计划，终态和历史计划行可以回看已提交声明。
 */
export function CurrentPlan({
  events,
  turnId,
}: {
  events: readonly TimelineEvent[];
  turnId?: string;
}) {
  const plan = useMemo(
    () =>
      taskPlan(
        buildItems(events).flatMap((item) =>
          item.kind === 'effect' && item.turnId === turnId ? [item.entry] : [],
        ),
      ),
    [events, turnId],
  );
  if (!turnId || !plan) return null;
  if (plan.steps.every((step) => step.status === 'completed')) return null;
  const stage = plan.steps.find((step) => step.status === 'in_progress');
  return (
    <Plan
      className="current-plan-dock"
      title={plan.title}
      label="当前计划"
      preview={stage?.text}
      defaultOpen
      scroll
      steps={plan.steps.map((step, index) => ({
        id: `${index}`,
        text: step.text,
        status: step.status === 'in_progress' ? 'running' : step.status,
      }))}
    />
  );
}
