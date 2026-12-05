/** 审计观测：只读记录 Effect 执行耗时与状态，遥测异常不得影响主流程。 */
import type { Effect } from '@archer/contracts';
import type { SessionEffectOutcome } from '@archer/agent';
import type { EffectExecutionRecord, HandlerContext } from './pipeline.js';

export function recordEffectAudit(params: {
  readonly effect: Effect;
  readonly context: HandlerContext;
  readonly outcome: SessionEffectOutcome | null;
  readonly startedAt: number;
  readonly sink?: (record: EffectExecutionRecord) => void;
}): void {
  const { effect, context, outcome, startedAt, sink } = params;
  if (!sink) return;
  try {
    sink({
      agentId: context.agentId,
      turnId: context.turnId,
      effectId: context.effectId,
      type: effect.type,
      status: outcome?.status ?? 'abandoned',
      durationMs: Math.max(0, context.now() - startedAt),
    });
  } catch (error) {
    context.logger?.warn('[Audit] 遥测回调执行异常（已隔离）', {
      agentId: context.agentId,
      effectId: context.effectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
