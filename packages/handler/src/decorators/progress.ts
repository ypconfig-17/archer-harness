/** 独立的流式进度装饰器：向 INFER 注入实时进度回调并在结束/中断时发布收尾帧。 */
import type { Decorator } from '@archer/agent';
import type { InferenceChunk, InferenceProgress } from '@archer/contracts';
import type { HandlerContext } from '../types.js';

export type ProgressSink = (
  turnId: string,
  effectId: string,
  chunk: InferenceChunk | null,
  phase: InferenceProgress['phase'],
  signal: AbortSignal,
) => void;

export function withProgress(publish: ProgressSink): Decorator<HandlerContext> {
  return (next) => ({
    async infer(operation, context) {
      if (!context) return next.infer(operation, context);
      let settled = false;
      const scopedContext: HandlerContext = {
        ...context,
        onInferenceProgress: (chunk) => {
          if (!settled && !context.signal.aborted && !context.isStopping()) {
            publish(operation.turnId, operation.id, chunk, 'generating', context.signal);
          }
        },
      };
      let phase: InferenceProgress['phase'] = 'interrupted';
      try {
        const outcome = await next.infer(operation, scopedContext);
        if (outcome.status === 'completed') phase = 'settled';
        return outcome;
      } finally {
        settled = true;
        publish(operation.turnId, operation.id, null, phase, context.signal);
      }
    },
    call: (operation, context) => next.call(operation, context),
  });
}
