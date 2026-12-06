/**
 * 审计观测装饰器：同时覆盖 infer 与 call，遥测异常绝不推翻已执行的事实结果。
 */

import type { SessionEffectOutcome } from '@archer/agent';
import type { HandlerDecorator } from '../decorator.js';
import type { EffectExecutionRecord, HandlerContext } from '../types.js';

export function createAuditDecorator(
  sink: (record: EffectExecutionRecord) => void,
): HandlerDecorator {
  const observe = async (
    type: 'INFER' | 'CALL',
    context: HandlerContext,
    run: () => Promise<SessionEffectOutcome | null>,
  ): Promise<SessionEffectOutcome | null> => {
    const startedAt = context.now();
    const outcome = await run();
    try {
      sink({
        agentId: context.agentId,
        turnId: context.turnId,
        effectId: context.effectId,
        type,
        status: outcome?.status ?? 'abandoned',
        durationMs: Math.max(0, context.now() - startedAt),
      });
    } catch (error) {
      const details = {
        decoratorId: 'audit',
        agentId: context.agentId,
        effectId: context.effectId,
        error: error instanceof Error ? error.message : String(error),
      };
      if (context.logger?.error) {
        context.logger.error('[HandlerDecorator] 审计回调执行异常（已隔离）', details);
      } else {
        context.logger?.warn('[HandlerDecorator] 审计回调执行异常（已隔离）', details);
      }
    }
    return outcome;
  };

  return {
    id: 'audit',
    wrap(next) {
      return {
        infer: (effect, context) => observe('INFER', context, () => next.infer(effect, context)),
        call: (effect, context) => observe('CALL', context, () => next.call(effect, context)),
      };
    },
  };
}
