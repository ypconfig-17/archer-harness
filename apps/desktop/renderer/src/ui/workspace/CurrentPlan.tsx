import { Icon, RecordDisclosure, ScrollArea } from '@archer/ui';
import { useMemo } from 'react';
import { buildItems, type TimelineEvent } from '../../lib/conversation';
import { taskPlan } from '../../lib/task-insights';

const stepLabels = {
  completed: '已完成',
  in_progress: '进行中',
  pending: '待处理',
};

/** 只读取当前轮已提交声明，不从上一轮猜测计划继承。 */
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
  const completed = plan.steps.filter((step) => step.status === 'completed').length;
  if (completed === plan.steps.length) return null;
  const stage = plan.steps.find((step) => step.status === 'in_progress');
  return (
    <RecordDisclosure
      className="current-plan-dock"
      defaultOpen
      summary={
        <>
          <Icon name="list" size="sm" />
          <span className="current-plan-heading">
            <span className="sr-only">当前计划：</span>
            <span className="current-plan-title" title={plan.title}>
              {plan.title}
            </span>
            {stage && (
              <span className="current-plan-stage-preview" title={stage.text}>
                {stage.text}
              </span>
            )}
          </span>
          <span className="current-plan-meta">
            <span className="current-plan-count">
              {completed}/{plan.steps.length}
            </span>
            <span>模型声明</span>
          </span>
          <Icon name="chevron-right" size="xs" className="current-plan-chevron" />
        </>
      }
    >
      {/* 保留完整声明及原有顺序，长计划只滚动步骤列表。 */}
      <ScrollArea className="current-plan-scroll">
        <ol aria-label="计划步骤">
          {plan.steps.map((step, index) => (
            <li key={index} data-status={step.status}>
              <span className="current-plan-step-mark">
                {step.status !== 'pending' && (
                  <Icon name={step.status === 'completed' ? 'check' : 'clock'} size="xs" />
                )}
              </span>
              <span>
                <span className="sr-only">{stepLabels[step.status]}：</span>
                {step.text}
              </span>
            </li>
          ))}
        </ol>
      </ScrollArea>
    </RecordDisclosure>
  );
}
