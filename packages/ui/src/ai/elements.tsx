import type { ComponentProps, ReactNode } from 'react';
import {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
} from './Trace.js';

/** 只组织一轮阅读结构，不推断任务状态，也不订阅外部事实。 */
export function AgentTurn({ children, ...props }: ComponentProps<'section'>) {
  return (
    <section {...props} className={`archer-agent-turn ${props.className ?? ''}`}>
      {children}
    </section>
  );
}

/** 图标由宿主通过语义 Icon 注入，避免包依赖桌面应用。 */
export function MessageHeader({
  icon,
  name,
  time,
  actions,
}: {
  icon?: ReactNode;
  name: string;
  time?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="archer-message-header">
      {icon}
      <strong>{name}</strong>
      {time && <time>{time}</time>}
      {actions && <div className="archer-message-actions">{actions}</div>}
    </header>
  );
}

export function ProgressParagraph({ children }: { children: ReactNode }) {
  return <div className="archer-progress-paragraph">{children}</div>;
}

/** 连续区间由宿主投影决定；展开状态由原生 details 保持。 */
export function ActivityGroup({
  title,
  meta,
  icon,
  defaultOpen = false,
  children,
}: {
  title: string;
  meta?: string;
  icon?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <Trace className="archer-activity-group">
      <TraceCollapsible defaultOpen={defaultOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine>
            {icon && <TraceIcon>{icon}</TraceIcon>}
            <TraceTitle>{title}</TraceTitle>
            {meta && <TraceDescription>{meta}</TraceDescription>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent keepMounted>{children}</TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

/** 授权、问答和对账动作由宿主提供，本组件不实现权限策略。 */
export function InteractionCard({
  title,
  icon,
  meta,
  children,
  actions,
}: {
  title: string;
  icon?: ReactNode;
  /** 模式标记、命令类别等标题侧信息，不承载权限判断。 */
  meta?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="archer-interaction">
      <header>
        {icon}
        <strong>{title}</strong>
        {meta}
      </header>
      <div>{children}</div>
      {actions && <footer>{actions}</footer>}
    </section>
  );
}
