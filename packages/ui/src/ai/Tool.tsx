import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../primitives/Icon.js';
import { Spinner } from './Spinner.js';
import {
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceAction,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
} from './Trace.js';

/** 宿主提供事实文案与局部视觉状态；组件不把断流、审批或超时推断为失败。 */
export function Tool({
  title,
  description,
  codeDescription = false,
  status,
  children,
  icon,
  meta,
  defaultOpen = false,
  onSelect,
}: {
  title: string;
  description?: ReactNode;
  /** 命令预览等技术原文使用等宽字阶，仍保持单行省略与完整悬停提示。 */
  codeDescription?: boolean;
  status?: 'running' | 'warning' | 'error' | 'pending';
  children?: ReactNode;
  icon?: ReactNode;
  /** 状态标签、授权标记等行尾信息，不参与展开逻辑。 */
  meta?: ReactNode;
  defaultOpen?: boolean;
  /** 提供后整行成为打开外部详情的入口，行内不再展开。 */
  onSelect?(): void;
}) {
  // null 明确不要前置图标。未传时，运行中保留转圈，其余调用仍用终端图标。
  const leading =
    icon === null ? null : (
      <TraceIcon>
        {icon ??
          (status === 'running' ? (
            <Spinner label="运行中" />
          ) : (
            <Icon name="terminal" size="sm" />
          ))}
      </TraceIcon>
    );
  const line = (
    <TraceLine className="ui-tool-line" status={status}>
      {leading}
      <TraceTitle>{title}</TraceTitle>
      {description && (
        <TraceDescription
          data-code={codeDescription ? 'true' : undefined}
          title={typeof description === 'string' ? description : undefined}
        >
          {description}
        </TraceDescription>
      )}
      {meta}
    </TraceLine>
  );
  if (onSelect) {
    const label = typeof description === 'string' && description ? `${title} ${description}` : title;
    return (
      <TraceAction onClick={onSelect} aria-label={label}>
        {line}
        <TraceIcon className="ui-trace-chevron">
          <Icon name="chevron-right" size="sm" />
        </TraceIcon>
      </TraceAction>
    );
  }
  if (children === undefined || children === null) return line;
  return (
    <TraceCollapsible defaultOpen={defaultOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted>{children}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** 只接收已获准展示的文本；流式思考期间自动展开，完成后自动收起并保留思考耗时。 */
export function Reasoning({ text, running = false }: { text: string; running?: boolean }) {
  const [open, setOpen] = useState<boolean>();
  const [duration, setDuration] = useState<number>();
  const startedAt = useRef<number | undefined>(undefined);
  const wasRunning = useRef(running);

  useEffect(() => {
    if (running) {
      if (startedAt.current === undefined) startedAt.current = Date.now();
      wasRunning.current = true;
      return;
    }
    if (wasRunning.current) {
      wasRunning.current = false;
      if (startedAt.current !== undefined) {
        const seconds = Math.max(1, Math.round((Date.now() - startedAt.current) / 1000));
        setDuration(seconds);
      }
      // 思考结束时若未手动固定展开，则自动折叠回单行摘要。
      setOpen((previous) => (previous === true ? false : previous));
    }
  }, [running]);

  const line = (
    <TraceLine status={running ? 'running' : undefined}>
      <TraceIcon>
        {running ? <Spinner label="正在思考" /> : <Icon name="spark" size="sm" />}
      </TraceIcon>
      <TraceTitle>{running ? '正在思考' : '思考记录'}</TraceTitle>
      {!running && duration !== undefined && <TraceDescription>{duration}s</TraceDescription>}
    </TraceLine>
  );
  if (!text) return line;
  return (
    <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted>
        <p className="ui-reasoning-text">{text}</p>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
