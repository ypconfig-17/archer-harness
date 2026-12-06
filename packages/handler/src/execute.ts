/**
 * Archer Handler — 统一 Effect 线性调度与 I/O 组合入口
 *
 * 执行顺序严格固定：
 * 1. 类型检查（仅接受 INFER / CALL / CALL_BATCH）
 * 2. 前置授权校验（CALL 先过 authorizeEffect，防装饰器误触发）
 * 3. 调用预先组合好的 EffectIOHandler（CALL_BATCH 扇出到同一个 io.call）
 */

import type { Effect } from '@archer/contracts';
import type { SessionEffectOutcome } from '@archer/agent';
import { authorizeEffect } from './call/authorization.js';
import { call, fanOutCallBatch } from './call/call-handler.js';
import { composeDecorators, type EffectIOHandler, type HandlerDecorator } from './decorator.js';
import { executeInference } from './infer/infer-handler.js';
import { isDispatchedEffect, type HandlerContext } from './types.js';

/**
 * 显式组合受约束的 EffectIOHandler：
 * 将声明式装饰器列表按顺序包裹在基础 { infer, call } 实现外层。
 */
export function createEffectIOHandler(
  decorators: readonly HandlerDecorator[] = [],
): EffectIOHandler {
  return composeDecorators({ infer: executeInference, call }, decorators);
}

/** 线性执行单个 Effect；提交先于执行由 Runtime 的 5 步主循环统一保证。 */
export async function executeEffect(
  effect: Effect,
  context: HandlerContext,
  ioHandler?: EffectIOHandler,
): Promise<SessionEffectOutcome | null> {
  if (!isDispatchedEffect(effect)) {
    return {
      status: 'failed',
      error: {
        code: 'EFFECT_UNSUPPORTED',
        message: `Effect 类型没有执行实现：${String((effect as { type: unknown }).type)}`,
      },
      durationMs: 0,
    };
  }

  const io = ioHandler ?? createEffectIOHandler(context.decorators ?? []);

  if (effect.type === 'INFER') {
    return io.infer(effect, context);
  }
  if (effect.type === 'CALL') {
    const authError = authorizeEffect(effect, context);
    return authError ?? io.call(effect, context);
  }
  return fanOutCallBatch(effect, context, io.call);
}
