/** 参数、交互形态和 Shell 准入由线性管线固定保证，Provider 不接管决策。 */
import { canonicalJson, validateInput, type Effect } from '@archer/contracts';
import type { SessionEffectOutcome } from '@archer/agent';
import type { HandlerContext } from '../types.js';

function reject(code: string, message: string): SessionEffectOutcome {
  return {
    status: 'failed',
    error: { code, message },
  };
}

/** 校验 Effect 是否满足执行授权；返回 null 表示通过，否则返回确定失败结果。 */
export function authorizeEffect(
  effect: Effect,
  context: HandlerContext,
): SessionEffectOutcome | null {
  if (effect.type === 'CALL_BATCH') {
    for (let i = 0; i < effect.calls.length; i += 1) {
      const error = context.batchErrors?.[i];
      if (error) return reject(error.code, error.message);
      const target = context.batchTargets?.[i];
      if (!target) return reject('EFFECT_UNSUPPORTED', 'Capability is unavailable.');
      if (canonicalJson(target.ref) !== canonicalJson(effect.calls[i]!.target)) {
        return reject('PERMISSION_DENIED', 'Batch capability differs from the admitted target.');
      }
      if (target.metadata.execution !== 'read' || target.metadata.interaction === 'human') {
        return reject(
          'PERMISSION_DENIED',
          'CALL_BATCH only allows read-only non-interactive capabilities.',
        );
      }
      // 批次子项共享提交前的历史，不能执行要求读取前一调用结果的能力。
      if (target.metadata.serial) {
        return reject('PERMISSION_DENIED', 'Capability requires a separate CALL.');
      }
    }
    return null;
  }

  if (effect.type !== 'CALL') return null;
  if (context.targetError) return reject(context.targetError.code, context.targetError.message);

  const target = context.target;
  if (!target) return reject('EFFECT_UNSUPPORTED', 'Capability is unavailable.');
  if (canonicalJson(target.ref) !== canonicalJson(effect.target)) {
    return reject('PERMISSION_DENIED', 'Capability differs from the admitted target.');
  }
  if (target.metadata.interaction !== effect.interaction) {
    return reject('PERMISSION_DENIED', 'Interaction declaration changed.');
  }
  if (target.metadata.execution === 'shell' && !context.allowShell) {
    return reject('PERMISSION_DENIED', 'Shell requires explicit turn authorization.');
  }
  // 观察恢复不按当前 Schema 重新校验历史参数：已提交输入是恢复依据，
  // 旧格式由目标能力的 recover 兼容解析；新版 Schema 只约束新的模型调用。
  if (!context.recovering) {
    try {
      validateInput(target.metadata.inputSchema, effect.input);
    } catch (error) {
      return reject('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error));
    }
  }
  return null;
}
