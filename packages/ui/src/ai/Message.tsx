import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../lib/cn.js';
import { Button } from '../primitives/Surface.js';
import { Tooltip } from '../primitives/Tooltip.js';

/** 消息只组织公开内容，用户原文与模型公开反馈由宿主明确区分。 */
export function Message({
  role,
  children,
  header,
  actions,
}: {
  role: 'user' | 'assistant';
  children: ReactNode;
  header?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <article
      className="ui-message"
      data-role={role}
      aria-label={role === 'user' ? '用户消息' : 'Agent 消息'}
    >
      {header}
      <div className="ui-message-body">{children}</div>
      {actions && <footer className="ui-message-actions">{actions}</footer>}
    </article>
  );
}

/** 消息操作组对齐 shadcn AI MessageActions，统一承载复制、重试等辅助动作。 */
export function MessageActions({
  className,
  children,
  ...props
}: ComponentProps<'div'>) {
  return (
    <div
      role="group"
      className={cn('inline-flex items-center gap-1', className)}
      {...props}
    >
      {children}
    </div>
  );
}

/** 消息操作按钮复用公共 Button 与 Tooltip，不另写原生悬停提示。 */
export function MessageAction({
  tooltip,
  label,
  variant = 'ghost',
  size = 'sm',
  children,
  ...props
}: ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
}) {
  const button = (
    <Button
      variant={variant}
      size={size}
      aria-label={props['aria-label'] ?? label ?? tooltip}
      {...props}
    >
      {children}
    </Button>
  );
  if (tooltip) {
    return <Tooltip label={tooltip}>{button}</Tooltip>;
  }
  return button;
}
