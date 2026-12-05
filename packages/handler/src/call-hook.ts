/**
 * CALL / CALL_BATCH 轻量生命周期钩子（无 next()）。
 *
 * before 按声明顺序串行执行，透传前一个 Hook 改写后的最新 input，支持短路跳过（skip）；
 * after 仅作只读观测与反馈，异常通过 logger 记录详情，绝不推翻已执行的 CallResult。
 */

import {
  CallResultSchema,
  type CallEffect,
  type CallResult,
  type JsonValue,
} from '@archer/contracts';
import type { EffectTarget, HandlerContext } from './pipeline.js';

export interface CallHookLogger {
  warn(message: string, details?: Record<string, unknown>): void;
  error?(message: string, details?: Record<string, unknown>): void;
}

export type CallDecision =
  | { readonly action: 'allow'; readonly input?: JsonValue }
  | { readonly action: 'skip'; readonly result: CallResult };

export interface CallBeforeContext {
  readonly callId: string;
  readonly effect: CallEffect;
  readonly target: EffectTarget;
  readonly input: JsonValue;
  readonly context: HandlerContext;
}

export interface CallAfterContext {
  readonly callId: string;
  readonly effect: CallEffect;
  readonly target: EffectTarget;
  readonly input: JsonValue;
  readonly result: CallResult;
  readonly context: HandlerContext;
}

export interface CallHook {
  readonly name?: string;
  before?(ctx: CallBeforeContext): Promise<CallDecision | void> | CallDecision | void;
  after?(ctx: CallAfterContext): Promise<void> | void;
}

export type BeforeHooksOutcome =
  | { readonly action: 'allow'; readonly input: JsonValue }
  | { readonly action: 'skip'; readonly result: CallResult; readonly input: JsonValue };

const defaultLogger: CallHookLogger = {
  warn(message, details) {
    console.warn(message, details);
  },
};

/** 串行执行 before 钩子，确保上一个 Hook 改写的 input 完整传递给下一个 Hook。 */
export async function runBeforeCallHooks(params: {
  readonly hooks: readonly CallHook[];
  readonly callId: string;
  readonly effect: CallEffect;
  readonly target: EffectTarget;
  readonly initialInput: JsonValue;
  readonly context: HandlerContext;
}): Promise<BeforeHooksOutcome> {
  const { hooks, callId, effect, target, initialInput, context } = params;
  let currentInput = initialInput;

  for (const hook of hooks) {
    if (!hook.before) continue;
    const decision = await hook.before({
      callId,
      effect,
      target,
      input: currentInput,
      context,
    });
    if (!decision) continue;
    if (decision.action === 'skip') {
      return {
        action: 'skip',
        result: CallResultSchema.parse(decision.result),
        input: currentInput,
      };
    }
    if (decision.action === 'allow' && decision.input !== undefined) {
      currentInput = decision.input;
    }
  }

  return { action: 'allow', input: currentInput };
}

/** 串行执行 after 钩子；异常必须记录 hook.name、callId 与详情，绝不推翻主结果。 */
export async function runAfterCallHooks(params: {
  readonly hooks: readonly CallHook[];
  readonly callId: string;
  readonly effect: CallEffect;
  readonly target: EffectTarget;
  readonly input: JsonValue;
  readonly result: CallResult;
  readonly context: HandlerContext;
}): Promise<void> {
  const { hooks, callId, effect, target, input, result, context } = params;
  const logger = context.logger ?? defaultLogger;

  for (const hook of hooks) {
    if (!hook.after) continue;
    try {
      await hook.after({
        callId,
        effect,
        target,
        input,
        result,
        context,
      });
    } catch (error) {
      const details = {
        hookName: hook.name ?? 'anonymous',
        callId,
        providerId: target.ref.providerId,
        capabilityId: target.ref.capabilityId,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      };
      if (logger.error) {
        logger.error('[CallHook] after 钩子执行异常（已隔离，不影响主结果）', details);
      } else {
        logger.warn('[CallHook] after 钩子执行异常（已隔离，不影响主结果）', details);
      }
    }
  }
}
