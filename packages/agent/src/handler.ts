/** Agent 调用逻辑操作的进程内契约，执行实现由宿主装配。 */
import type {
  AgentDraft,
  CallBatchEffect,
  CallEffect,
  Effect,
  InferEffect,
} from '@archer/contracts';
import type { SessionEffectOutcome } from './session-decision.js';
import type { SessionState } from './session.js';

export interface AgentOperation<T extends Effect = Effect> {
  readonly id: string;
  /** 重新准入时只允许原 Turn 使用这份操作与计算事实。 */
  readonly turnId: string;
  readonly input: T;
  /** 纯策略计算的下一步事实，如操作意图、消息、复核标记。物理 I/O 只消费 input。 */
  readonly plannedFacts: readonly AgentDraft[];
}

export type HandlerOutcome = SessionEffectOutcome & {
  /** 持久化组合确认后的纯事实投影，包含本操作期间已提交的内部请求和会话变更。 */
  readonly committedState?: SessionState;
};

export interface Handler<TContext = unknown> {
  infer(operation: AgentOperation<InferEffect>, context?: TContext): Promise<HandlerOutcome>;
  call(
    operation: AgentOperation<CallEffect | CallBatchEffect>,
    context?: TContext,
  ): Promise<HandlerOutcome>;
}

/** 组合顺序从外到内，每一层共享同一个操作与结算契约。 */
export type Decorator<TContext = unknown> = (next: Handler<TContext>) => Handler<TContext>;

export function compose<TContext = unknown>(
  base: Handler<TContext>,
  decorators: readonly Decorator<TContext>[],
): Handler<TContext> {
  return decorators.reduceRight((next, decorate) => decorate(next), base);
}

export type SuspensionReason = 'wait' | 'unknown' | 'cancelled' | 'stale_basis' | 'stop';

/** 向运行方传递受控挂起，避免把等待与不确定副作用伪装成工具结果。 */
export class ExecutionSuspended extends Error {
  constructor(readonly reason: SuspensionReason) {
    super(`Execution suspended: ${reason}`);
    this.name = 'ExecutionSuspended';
  }
}
