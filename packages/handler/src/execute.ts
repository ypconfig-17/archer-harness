/** Handler 的末端执行能力。通过显式 ExecutionContext 消费准入后的物理 I/O 端口。 */
import {
  compose,
  ExecutionSuspended,
  type Decorator,
  type Handler,
  type SessionEffectOutcome,
} from '@archer/agent';
import { ArcherError } from '@archer/contracts';
import { call, fanOutCallBatch } from './call/call-handler.js';
import { executeInference } from './infer/infer-handler.js';
import type { HandlerContext } from './types.js';

function requireOutcome(outcome: SessionEffectOutcome | null): SessionEffectOutcome {
  if (outcome === null) throw new ExecutionSuspended('stop');
  return outcome;
}

function requireContext(context: HandlerContext | undefined): HandlerContext {
  if (!context) {
    throw new ArcherError('CONFLICT', '缺少受保护的执行上下文');
  }
  return context;
}

export function createBaseHandler(
  batchDecorators: readonly Decorator<HandlerContext>[] = [],
): Handler<HandlerContext> {
  return {
    async infer(operation, context) {
      return requireOutcome(await executeInference(operation.input, requireContext(context)));
    },
    async call(operation, context) {
      const { input } = operation;
      const ctx = requireContext(context);
      switch (input.type) {
        case 'CALL': {
          return requireOutcome(await call(input, ctx));
        }
        case 'CALL_BATCH': {
          // 子项共享已提交的父批次与借用，只经过同协议的逐项装饰与固定只读能力。
          return requireOutcome(
            await fanOutCallBatch(input, ctx, async (item, itemContext) => {
              const child = compose(createBaseHandler(), batchDecorators);
              try {
                return await child.call(
                  {
                    id: itemContext.effectId,
                    turnId: operation.turnId,
                    input: item,
                    plannedFacts: [],
                  },
                  itemContext,
                );
              } catch (error) {
                if (error instanceof ExecutionSuspended && error.reason === 'stop') return null;
                throw error;
              }
            }),
          );
        }
        default:
          return {
            status: 'failed',
            error: { code: 'EFFECT_UNSUPPORTED', message: 'Effect 类型没有执行实现。' },
            durationMs: 0,
          };
      }
    },
  };
}
