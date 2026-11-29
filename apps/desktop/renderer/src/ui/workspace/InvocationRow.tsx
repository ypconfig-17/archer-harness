import type { KeyboardEventHandler } from 'react';
import {
  Button,
  Icon,
  TraceAction,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@archer/ui';
import type { EffectEntry } from '../../lib/conversation';
import { durationText, operationDisplay, operationState } from '../../lib/operation';
import { traceStatus, traceTone } from './trace-status';

/** 活动面板保留完整多列明细；主对话紧凑态直接复用 @archer/ui 原生 Trace 行。 */
export function InvocationRow({
  entry,
  compact = false,
  selected,
  onSelect,
  onKeyDown,
  seq,
}: {
  entry: EffectEntry;
  compact?: boolean;
  selected?: boolean;
  onSelect?(): void;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
  seq?: number;
}) {
  const display = operationDisplay(entry);
  const state = operationState(entry);
  if (compact) {
    const line = (
      <TraceLine status={traceStatus(state.tone)}>
        <TraceIcon>
          <Icon name={display.icon} size="sm" />
        </TraceIcon>
        <TraceTitle title={display.target || display.title}>
          {display.title}
          {display.target && <span className="trace-target">{display.target}</span>}
        </TraceTitle>
        {state.tone !== 'ok' && (
          <TraceDescription data-tone={traceTone(state.tone)}>{state.label}</TraceDescription>
        )}
      </TraceLine>
    );
    return onSelect ? (
      <TraceAction aria-pressed={selected} onClick={onSelect} onKeyDown={onKeyDown}>
        {line}
      </TraceAction>
    ) : (
      line
    );
  }
  const duration =
    entry.end && 'durationMs' in entry.end.data ? entry.end.data.durationMs : undefined;
  const usage =
    entry.end?.type === 'effect.completed' && entry.end.data.effectType === 'INFER'
      ? entry.end.data.result.usage
      : undefined;
  const content = (
    <>
      <time title={`记录 #${seq}`}>
        {new Date(entry.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
      </time>
      <span>{entry.effectType === 'INFER' ? '模型' : '工具'}</span>
      <span className="invocation-name">
        <Icon name={display.icon} size="sm" />
        <strong>{display.title}</strong>
        <small
          title={display.target}
          data-command={display.icon === 'terminal' ? 'true' : undefined}
        >
          {display.target}
        </small>
      </span>
      <span data-tone={state.tone}>{state.label}</span>
      <span>{duration === undefined ? '—' : durationText(duration)}</span>
      <span>
        {usage
          ? `${usage.promptTokens.toLocaleString()} / ${usage.completionTokens.toLocaleString()}`
          : '—'}
      </span>
    </>
  );
  // 两处点击均选择同一调用身份；未提供详情入口时保留普通文本。
  return onSelect ? (
    <Button
      variant="ghost"
      className="invocation-row"
      aria-pressed={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      {content}
    </Button>
  ) : (
    <div className="invocation-row">{content}</div>
  );
}
