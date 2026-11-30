import { Icon } from '../primitives/Icon.js';
import { PlanSteps, type PlanStepView } from './Plan.js';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
} from './Trace.js';

export interface PlanVersionView {
  revision: number;
  title: string;
  steps: readonly PlanStepView[];
}

/** 版本只展示宿主声明的快照，不猜测步骤身份或生成不存在的阶段变化。 */
export function PlanHistory({ versions }: { versions: readonly PlanVersionView[] }) {
  if (!versions.length) return null;
  return (
    <Trace className="ui-plan-history">
      <TraceCollapsible>
        <TraceCollapsibleTrigger className="ui-plan-trigger">
          <TraceLine>
            <TraceIcon>
              <Icon name="clock" size="sm" />
            </TraceIcon>
            <TraceTitle>计划更新记录</TraceTitle>
            <TraceDescription className="ui-plan-meta">{versions.length} 个版本</TraceDescription>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="ui-plan-content" keepMounted>
          <Trace>
            {versions.map((version) => {
              const completed = version.steps.filter((step) => step.status === 'completed').length;
              return (
                <TraceCollapsible key={version.revision}>
                  <TraceCollapsibleTrigger className="ui-plan-trigger">
                    <TraceLine>
                      <TraceTitle>第 {version.revision} 版</TraceTitle>
                      <TraceDescription className="ui-plan-meta">
                        {completed}/{version.steps.length} 步完成
                      </TraceDescription>
                    </TraceLine>
                  </TraceCollapsibleTrigger>
                  <TraceCollapsibleContent className="ui-plan-content" keepMounted>
                    <p className="ui-plan-version-title">{version.title}</p>
                    <PlanSteps steps={version.steps} historical />
                  </TraceCollapsibleContent>
                </TraceCollapsible>
              );
            })}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
