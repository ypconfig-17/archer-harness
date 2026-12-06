/**
 * 统一 I/O 扩展原语：EffectIOHandler { infer, call } 与受约束的 HandlerDecorator。
 *
 * 装饰器只包裹中间可扩展区；最外层 Journal 与最内层 Authorization 关口由宿主锁死，不可绕过。
 * 具体内置装饰器实现统一存放在 ./decorators/ 目录。
 */

import type { CallEffect, InferEffect } from '@archer/contracts';
import type { SessionEffectOutcome } from '@archer/agent';
import type { HandlerContext } from './types.js';

export interface DecoratorLogger {
  warn(message: string, details?: Record<string, unknown>): void;
  error?(message: string, details?: Record<string, unknown>): void;
}

/** 极简 I/O 边界：全系统只有 infer 与 call 两个方法；CALL_BATCH 由外层入口扇出到 call。 */
export interface EffectIOHandler {
  infer(effect: InferEffect, context: HandlerContext): Promise<SessionEffectOutcome | null>;
  call(effect: CallEffect, context: HandlerContext): Promise<SessionEffectOutcome | null>;
}

/** 唯一 I/O 行为扩展原语；必须声明稳定 id 以便调用链追踪与故障定位。 */
export interface HandlerDecorator {
  readonly id: string;
  wrap(next: EffectIOHandler): EffectIOHandler;
}

/** 按声明顺序组合装饰器（数组靠前者位于外层）。 */
export function composeDecorators(
  base: EffectIOHandler,
  decorators: readonly HandlerDecorator[],
): EffectIOHandler {
  return decorators.reduceRight<EffectIOHandler>((next, decorator) => decorator.wrap(next), base);
}
