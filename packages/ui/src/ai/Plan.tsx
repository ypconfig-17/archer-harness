import type { ReactNode } from 'react';
import { Icon, type IconName } from '../primitives/Icon.js';
import { ScrollArea } from '../primitives/ScrollArea.js';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from './Trace.js';

export interface PlanStepView {
  id: string;
  text: string;
  status: 'pending' | 'running' | 'completed';
  icon?: ReactNode;
}

const stepPresentation = {
  pending: { label: '待处理', icon: 'circle' },
  running: { label: '进行中', icon: 'clock' },
  completed: { label: '已完成', icon: 'check-circle' },
  stopped: { label: '已停止', icon: 'clock' },
} satisfies Record<PlanStepView['status'] | 'stopped', { label: string; icon: IconName }>;

/** 当前声明和历史快照共用步骤行，历史快照中的进行中状态只供回看。 */
export function PlanSteps({
  steps,
  executionStopped = false,
  historical = false,
}: {
  steps: readonly PlanStepView[];
  executionStopped?: boolean;
  historical?: boolean;
}) {
  return (
    <Trace>
      <ol className="ui-plan-steps" aria-label="计划声明步骤">
        {steps.map((step) => {
          // 终态只停止视觉提示，完成数仍取自最后一次声明。
          const status = executionStopped && step.status === 'running' ? 'stopped' : step.status;
          const presentation = stepPresentation[status];
          return (
            <li key={step.id} data-status={status}>
              <TraceLine
                status={
                  status === 'pending' || (status === 'running' && !historical) ? status : undefined
                }
              >
                <TraceIcon>{step.icon ?? <Icon name={presentation.icon} size="sm" />}</TraceIcon>
                <TraceTitle>
                  <span className="sr-only">{presentation.label}：</span>
                  {step.text}
                </TraceTitle>
              </TraceLine>
            </li>
          );
        })}
      </ol>
    </Trace>
  );
}

/** 按 shadcn/ui Plan 组合 Trace。计数与步骤都来自声明，不能推断工具结果或任务成功。 */
export function Plan({
  title,
  label,
  preview,
  explanation,
  steps,
  icon = <Icon name="list" size="sm" />,
  executionStopped = false,
  scroll = false,
  className,
  children,
  ...disclosure
}: {
  title: string;
  /** 折叠入口的无障碍前缀。 */
  label?: string;
  /** 折叠时优先展示当前步骤。 */
  preview?: string;
  explanation?: string;
  steps: readonly PlanStepView[];
  icon?: ReactNode;
  executionStopped?: boolean;
  /** 长计划只滚动步骤列表，标题和说明保持可见。 */
  scroll?: boolean;
  className?: string;
  /** 修订记录等补充内容与步骤共用同一个展开入口。 */
  children?: ReactNode;
} & (
  | { open?: undefined; defaultOpen?: boolean; onOpenChange?: never }
  | { open: boolean; onOpenChange: (open: boolean) => void; defaultOpen?: never }
)) {
  const completed = steps.filter((step) => step.status === 'completed').length;
  const stepList = <PlanSteps steps={steps} executionStopped={executionStopped} />;

  return (
    <Trace className={['archer-plan', className].filter(Boolean).join(' ')}>
      <TraceCollapsible {...disclosure}>
        <TraceCollapsibleTrigger className="ui-plan-trigger">
          <TraceLine>
            <TraceIcon>{icon}</TraceIcon>
            <TraceTitle className="ui-plan-heading">
              {label && <span className="sr-only">{label}：</span>}
              <span className="ui-plan-title" title={title}>
                {title}
              </span>
              {preview && (
                <span className="ui-plan-preview" title={preview}>
                  {preview}
                </span>
              )}
            </TraceTitle>
            <TraceDescription className="ui-plan-meta">
              <span className="ui-plan-count">
                {completed}/{steps.length}
              </span>{' '}
              · 模型声明
            </TraceDescription>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="ui-plan-content" keepMounted>
          {scroll ? <ScrollArea className="ui-plan-scroll">{stepList}</ScrollArea> : stepList}
          {explanation && <p className="ui-plan-explanation">{explanation}</p>}
          {children}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
