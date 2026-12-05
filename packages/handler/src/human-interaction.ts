/** 人工交互检查：合法人工 CALL 先提交等待，不执行底层能力也不伪造完成结果。 */
import { validateInput, type Effect } from '@archer/contracts';
import type { HandlerContext } from './pipeline.js';

export function canSuspendHumanInteraction(effect: Effect, context: HandlerContext): boolean {
  if (effect.type !== 'CALL' || effect.interaction !== 'human') return false;
  if (context.targetError || context.target?.metadata.interaction !== 'human') return false;
  try {
    validateInput(context.target.metadata.inputSchema, effect.input);
    return true;
  } catch {
    return false;
  }
}
