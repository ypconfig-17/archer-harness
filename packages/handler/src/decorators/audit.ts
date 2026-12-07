/** 审计记录真实进入执行链的推理与工具调用，遥测异常与结果结算隔离。 */
import {
  ExecutionSuspended,
  type AgentOperation,
  type Decorator,
  type HandlerOutcome,
} from '@archer/agent';
import type { DecoratorLogger, EffectExecutionRecord, HandlerContext } from '../types.js';

export function withAudit(
  sink: (record: EffectExecutionRecord) => void,
  options: { agentId: string; now: () => number; logger?: DecoratorLogger },
): Decorator<HandlerContext> {
  const { agentId, now, logger } = options;
  async function observe(
    type: 'INFER' | 'CALL',
    operation: AgentOperation,
    run: () => Promise<HandlerOutcome>,
  ): Promise<HandlerOutcome> {
    const startedAt = now();
    const record = (status: EffectExecutionRecord['status']) => {
      try {
        sink({
          agentId,
          turnId: operation.turnId,
          effectId: operation.id,
          type,
          status,
          durationMs: Math.max(0, now() - startedAt),
        });
      } catch (error) {
        const details = {
          decoratorId: 'audit',
          agentId,
          effectId: operation.id,
          error: error instanceof Error ? error.message : String(error),
        };
        if (logger?.error) {
          logger.error('[Decorator] 审计回调执行异常（已隔离）', details);
        } else {
          logger?.warn('[Decorator] 审计回调执行异常（已隔离）', details);
        }
      }
    };
    try {
      const outcome = await run();
      record(outcome.status);
      return outcome;
    } catch (error) {
      if (error instanceof ExecutionSuspended && error.reason === 'stop') record('abandoned');
      throw error;
    }
  }

  return (next) => ({
    infer: (op, context) => observe('INFER', op, () => next.infer(op, context)),
    // 批次逐项观测，父操作的结果由外层持久化统一记录。
    call: (op, context) =>
      op.input.type === 'CALL'
        ? observe('CALL', op, () => next.call(op, context))
        : next.call(op, context),
  });
}
