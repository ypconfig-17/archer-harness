import {
  ExecutionSuspended,
  outcomeFromSettledEffect,
  type AgentOperation,
  type Handler,
  type SessionState,
} from '@archer/agent';
import { ArcherError, canonicalJson } from '@archer/contracts';

/** 使用已折叠事实重演 Handler 结果。缺失或不匹配的意图立即终止重演。 */
export function createReplayHandler(state: SessionState): Handler {
  const replay = async (operation: AgentOperation) => {
    const effect = state.turns
      .get(operation.turnId)
      ?.effects.find((candidate) => candidate.effectId === operation.id);
    if (!effect || canonicalJson(effect.effect) !== canonicalJson(operation.input)) {
      throw new ArcherError('CONFLICT', `回放意图 ${operation.id} 与已提交事实不匹配`);
    }
    const outcome = outcomeFromSettledEffect(effect);
    if (outcome) return outcome;
    if (effect.status === 'started' || effect.status === 'unknown') {
      throw new ExecutionSuspended('unknown');
    }
    throw new ExecutionSuspended('wait');
  };
  return { infer: replay, call: replay };
}
