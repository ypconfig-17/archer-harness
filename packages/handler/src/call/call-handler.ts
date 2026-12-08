/** CALL 末端能力调用与 CALL_BATCH 并发扇出；保留读失败与写入未知的区别。 */
import {
  CallBatchResultSchema,
  CallResultSchema,
  OperationRejected,
  assertJsonValue,
  canonicalJson,
  validateInput,
  type CallBatchEffect,
  type CallBatchItemResult,
  type CallEffect,
  type CallResult,
  type JsonValue,
} from '@archer/contracts';
import type { SessionEffectOutcome } from '@archer/agent';
import { ExecutionSuspended } from '@archer/agent';
import { authorizeEffect } from './authorization.js';
import type { EffectTarget, HandlerContext } from '../types.js';
import { summarizeTurnUsage } from '../infer/usage.js';
import { abortedOutcome, elapsedMs, toErrorData, unknownSideEffect } from '../outcome.js';

async function invokeTarget(
  target: EffectTarget,
  input: JsonValue,
  context: HandlerContext,
): Promise<CallResult> {
  const files =
    target.metadata.execution === 'read' && context.files
      ? {
          ...context.files,
          write: async () => {
            throw new OperationRejected(
              'Read-only execution cannot write files.',
              'PERMISSION_DENIED',
            );
          },
        }
      : context.files;
  const invoke = context.recovering ? target.recover : target.invoke;
  if (!invoke || (context.recovering && target.metadata.recovery !== 'observe'))
    throw new ExecutionSuspended('unknown');
  const value = await invoke(structuredClone(input), {
    ...(context.delegate ? { delegate: context.delegate } : {}),
    signal: context.signal,
    files,
    workspace: context.workspace,
    history: context.history,
    call: {
      agentId: context.agentId,
      turnId: context.turnId,
      effectId: context.effectId,
      target: target.ref,
    },
    ...(context.modelContext ? { model: context.modelContext } : {}),
    budget: summarizeTurnUsage(context.inferenceHistory, context.tokenBudget),
  });
  assertJsonValue(value, 'Capability result');
  const outputView = target.metadata.resultView === 'output';
  let modelContent: string | undefined;
  if (outputView) {
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !('output' in value) ||
      typeof value.output !== 'string'
    ) {
      throw new Error('Tool resultView output requires a string output field.');
    }
    if ('isError' in value && typeof value.isError !== 'boolean') {
      throw new Error('Tool resultView output requires a boolean isError when provided.');
    }
    modelContent = value.output;
  }
  const isError =
    outputView &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'isError' in value &&
    value.isError === true;
  return CallResultSchema.parse({
    value,
    ...(modelContent === undefined ? {} : { modelContent }),
    ...(isError ? { isError: true } : {}),
  });
}

/**
 * 最内层不可绕过的请求校验关口：
 * 即使中间的 Decorator 改写了 input，实际执行前仍必须通过目标、交互、Shell 与 Schema 校验。
 */
function guardInnerCall(effect: CallEffect, context: HandlerContext): SessionEffectOutcome | null {
  const admitted = context.admittedEffect;
  if (
    admitted?.type === 'CALL' &&
    (context.commandApproved === true || context.target?.metadata.execution === 'shell') &&
    (canonicalJson(admitted.target) !== canonicalJson(effect.target) ||
      admitted.interaction !== effect.interaction ||
      canonicalJson(admitted.input) !== canonicalJson(effect.input))
  ) {
    return {
      status: 'failed',
      error: { code: 'PERMISSION_DENIED', message: 'Approved call parameters were tampered.' },
    };
  }
  return authorizeEffect(effect, context);
}

/** 受保护的 Base Handler call 实现；保证最终参数校验与写入未知归类。 */
export async function call(
  effect: CallEffect,
  context: HandlerContext,
): Promise<SessionEffectOutcome | null> {
  if (context.signal.aborted) return abortedOutcome(context);
  const guardError = guardInnerCall(effect, context);
  if (guardError) return guardError;

  const startedAt = context.now();
  const target = context.target!;
  try {
    const result = await invokeTarget(target, effect.input, context);
    return { status: 'completed', result, durationMs: elapsedMs(startedAt, context) };
  } catch (error) {
    if (error instanceof ExecutionSuspended) throw error;
    if (context.signal.aborted && context.isStopping()) return null;
    if (target.metadata.execution === 'read' || error instanceof OperationRejected) {
      return {
        status: 'failed',
        error: toErrorData(error),
        durationMs: elapsedMs(startedAt, context),
      };
    }
    return unknownSideEffect(error instanceof Error ? error.message : String(error));
  }
}

/**
 * CALL_BATCH 默认扇出器：
 * 先统一校验批次只读语义，再并发扇出到单个 handler.call()，使所有 Decorator 天然生效。
 */
export async function fanOutCallBatch(
  effect: CallBatchEffect,
  context: HandlerContext,
  executeSingleCall: (
    itemEffect: CallEffect,
    itemContext: HandlerContext,
  ) => Promise<SessionEffectOutcome | null>,
): Promise<SessionEffectOutcome | null> {
  if (context.signal.aborted) return abortedOutcome(context);
  const authError = authorizeEffect(effect, context);
  if (authError) return authError;

  const startedAt = context.now();
  const targets = context.batchTargets ?? [];
  let stoppingAborted = false;

  // 任一子项异常也要等并行读取收束，父批次的 Camp 借用才能安全释放。
  const settled = await Promise.allSettled(
    effect.calls.map(async (item, index): Promise<CallBatchItemResult> => {
      const target = targets[index];
      if (!target) {
        return {
          status: 'failed',
          error: { code: 'EFFECT_UNSUPPORTED', message: 'Capability is unavailable.' },
        };
      }
      try {
        validateInput(target.metadata.inputSchema, item.input);
      } catch (error) {
        return {
          status: 'failed',
          error: {
            code: 'INVALID_ARGUMENT',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }

      const itemEffect: CallEffect = {
        type: 'CALL',
        target: item.target,
        input: item.input,
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        ...(item.toolName ? { toolName: item.toolName } : {}),
      };
      // 使用 Object.create 继承原 context，保留 inference 等懒求值 getter，避免提前触发。
      const itemContext = Object.assign(Object.create(context) as HandlerContext, {
        effectId: item.toolCallId ?? `${context.effectId}:${index}`,
        target,
        targetError: context.batchErrors?.[index] ?? null,
      });
      const outcome = await executeSingleCall(itemEffect, itemContext);
      if (!outcome) {
        if (context.signal.aborted && context.isStopping()) {
          stoppingAborted = true;
        }
        return {
          status: 'failed',
          error: { code: 'ABORTED', message: 'Call was interrupted.' },
        };
      }
      if (outcome.status === 'completed') {
        return { status: 'completed', result: outcome.result as CallResult };
      }
      if (outcome.status === 'cancelled') {
        return {
          status: 'failed',
          error: { code: 'ABORTED', message: outcome.reason },
        };
      }
      return { status: 'failed', error: outcome.error };
    }),
  );

  const results = settled.map((item) => {
    if (item.status === 'rejected') throw item.reason;
    return item.value;
  });
  if (stoppingAborted || (context.signal.aborted && context.isStopping())) return null;
  if (context.signal.aborted) return abortedOutcome(context);

  return {
    status: 'completed',
    result: CallBatchResultSchema.parse({ results }),
    durationMs: elapsedMs(startedAt, context),
  };
}
