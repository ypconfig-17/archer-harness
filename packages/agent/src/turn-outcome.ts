/** 指定 Turn 的纯事实投影；调用方必须提供从创建到终态的完整事件。 */
import type { Snapshot, TurnEvent } from '@archer/contracts';

/** 仅从指定 Turn 的已提交事件流提取最终输出与统计，不读取全局消息或伪造用量。 */
export function projectTurnOutcome(events: readonly Snapshot<TurnEvent>[]) {
  const stats = {
    status: 'incomplete',
    stopReason: 'unconfirmed',
    durationMs: null as number | null,
    inferenceSteps: 0,
    inferenceRequests: 0,
    toolCalls: 0,
    usage: { reportedRequests: 0, unknownRequests: 0, promptTokens: 0, completionTokens: 0 },
  };
  let startedAt: number | undefined;
  let lastAssistantContent = '';
  let summary: string | undefined;
  const calls = new Map<string, number>();

  for (const event of events) {
    if (event.type === 'turn.created') startedAt = event.data.createdAt;
    if (event.type === 'inference.started') stats.inferenceSteps += 1;
    // 每个真实请求先记为未知；只有带用量的已提交响应才能转为已报告，不能用零补齐。
    if (event.type === 'inference.requested') {
      stats.inferenceRequests += 1;
      stats.usage.unknownRequests += 1;
    }
    if (event.type === 'inference.responded' && event.data.result.usage) {
      const usage = event.data.result.usage;
      stats.usage.reportedRequests += 1;
      stats.usage.unknownRequests -= 1;
      stats.usage.promptTokens += usage.promptTokens;
      stats.usage.completionTokens += usage.completionTokens;
    }
    if (event.type === 'message.appended' && event.data.message.role === 'assistant') {
      lastAssistantContent = event.data.message.content;
    }
    if (event.type === 'effect.created') {
      const effect = event.data.effect;
      if (effect.type === 'CALL' || effect.type === 'CALL_BATCH') {
        calls.set(event.data.effectId, effect.type === 'CALL' ? 1 : effect.calls.length);
      }
    }
    // 只统计实际开始的调用，意图创建不代表执行；批次按子项计数，不代表成功次数。
    if (event.type === 'effect.started') {
      stats.toolCalls += calls.get(event.data.effectId) ?? 0;
    }
    if (
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.cancelled'
    ) {
      stats.status = event.type.slice('turn.'.length);
      if (event.type === 'turn.completed') {
        stats.stopReason = event.data.stopReason;
        summary = event.data.summary;
      } else if (event.type === 'turn.failed') {
        stats.stopReason = event.data.error.message;
      } else {
        stats.stopReason = event.data.reason ?? 'cancelled';
      }
      if (startedAt !== undefined) {
        stats.durationMs = Math.max(0, event.data.completedAt - startedAt);
      }
    }
  }

  return {
    output: summary ?? lastAssistantContent,
    stats,
  };
}

/** 只从指定 Turn 的已提交请求读取最近实际路由，不访问环境或全局模型默认值。 */
export function turnModel(
  state: import('./session-state.js').SessionState,
  turn: import('./session-state.js').SessionTurn,
): import('@archer/contracts').OperationModelContext {
  const last = turn.effects
    .flatMap((effect) => effect.inferenceRequests)
    .filter((request) => request.status === 'completed' && request.result)
    .at(-1)?.result;
  return {
    config: { ...state.inference, ...turn.inference },
    ...(last
      ? {
          resolved: {
            ...(last.provider ? { provider: last.provider } : {}),
            ...(last.model ? { model: last.model } : {}),
            ...(last.reasoningLevel ? { reasoning: last.reasoningLevel } : {}),
          },
        }
      : {}),
  };
}
