/**
 * Archer Harness — Effect 执行管线
 *
 * 决策层只提交 dispatch_effect 命令；Runtime 用 handler 解释具体 Effect。
 * 固定包装器负责提交、人工等待与授权；末端 handler 只解释能力。
 */

import type {
  Effect,
  Inference,
  InferenceChunk,
  KernelError,
  FileAccess,
  CapabilityRef,
  ToolMetadata,
  OperationContext,
  JsonValue,
  Workspace,
  Preparation,
  InferEffect,
  InferResult,
} from '@archer/contracts';
import type { CallHook, CallHookLogger } from './call-hook.js';
import type { CognitionGatePort } from './cognition.js';
import { authorizeEffect } from './authorization.js';
import { recordEffectAudit } from './audit.js';
import { call, callBatch } from './call.js';
import { executeInference } from './inference-pipeline.js';
import type {
  SessionEffectOutcome,
  SessionInferenceRequest,
  SessionCompaction,
} from '@archer/agent';

export type { EffectExecutionRecord } from '@archer/contracts';

/** 当前允许通过管线执行的 Effect 类型；其余类型由 Runtime 直接拒绝或走等待 */
export type DispatchedEffectType = 'INFER' | 'CALL' | 'CALL_BATCH';

/** 判断 Effect 是否通过 handler 管线执行 */
export function isDispatchedEffect(
  effect: Effect,
): effect is Extract<Effect, { type: DispatchedEffectType }> {
  return effect.type === 'CALL' || effect.type === 'CALL_BATCH' || effect.type === 'INFER';
}

/** 本次 CALL 的固定 Provider 实现，函数仅存在于进程内。 */
export interface EffectTarget {
  readonly ref: CapabilityRef;
  readonly metadata: ToolMetadata;
  readonly invoke: (input: JsonValue, context: OperationContext) => JsonValue | Promise<JsonValue>;
}

/** 宿主的唯一日志提交端口；包装器不能绕过 Agent 串行边界写入存储 */
export interface ExecutionJournal {
  begin(): Promise<boolean>;
  complete(outcome: SessionEffectOutcome): Promise<void>;
  suspend(): Promise<void>;
}

/** 提交确认失败不能降级为 Provider 失败，否则会继续使用不确定事实。 */
export class ExecutionCommitError extends Error {
  constructor(cause: unknown) {
    super('Execution fact commit failed.', { cause });
  }
}

/** Handler 执行所需的进程内上下文，不进入事件载荷。 */
export interface HandlerContext {
  readonly history?: import('@archer/contracts').HistoryReader;
  readonly executionFacts?: readonly import('./execution-reference.js').ExecutionFact[];
  readonly tokenBudget?: number;
  readonly inferenceHistory: readonly SessionInferenceRequest[];
  readonly effectRequests: readonly SessionInferenceRequest[];
  readonly compactions: readonly SessionCompaction[];
  readonly executeInference: (
    request: InferEffect,
    purpose: 'agent' | 'compaction',
    run: () => Promise<InferResult>,
  ) => Promise<SessionInferenceRequest>;
  readonly commitCompaction: (
    requestId: string,
    coveredMessageCount: number,
  ) => Promise<SessionCompaction>;
  readonly agentId: string;
  readonly turnId: string;
  readonly effectId: string;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly inference: Inference;
  /** 只观察临时文本，不参与决策或持久化提交。 */
  readonly onInferenceProgress?: (chunk: InferenceChunk) => void;
  readonly allowShell?: boolean;
  readonly journal?: ExecutionJournal;
  readonly files?: FileAccess;
  readonly workspace?: Workspace;
  readonly prepare: (request: Preparation) => Promise<JsonValue>;
  readonly cognition?: CognitionGatePort;
  readonly callHooks?: readonly CallHook[];
  readonly logger?: CallHookLogger;
  readonly target: EffectTarget | null;
  readonly targetError: KernelError | null;
  readonly batchTargets?: readonly (EffectTarget | null)[];
  readonly batchErrors?: readonly (KernelError | null)[];
  /**
   * Runtime 正在停止。停止期间的中止无法区分“未执行”与“已执行但结果未知”，
   * handler 返回 null 保留 started，交给恢复流程判定。
   */
  readonly isStopping: () => boolean;
}

/**
 * 一次 Effect 执行的结果。
 *
 * null 表示停止期间中止且结果未知，Runtime 不得提交完成事实。
 */
export type EffectHandler = (
  effect: Effect,
  context: HandlerContext,
) => Promise<SessionEffectOutcome | null>;

/**
 * 线性执行单个 Effect：类型检查 → 授权校验 → 能力执行（INFER / CALL / CALL_BATCH）→ 审计观测。
 * 不再使用多层洋葱中间件；提交先于执行由 Runtime 的 5 步主循环统一保证。
 */
export async function executeEffect(
  effect: Effect,
  context: HandlerContext,
  onEffectExecuted?: (record: import('@archer/contracts').EffectExecutionRecord) => void,
): Promise<SessionEffectOutcome | null> {
  const startedAt = context.now();
  let outcome: SessionEffectOutcome | null;

  if (!isDispatchedEffect(effect)) {
    outcome = {
      status: 'failed',
      error: {
        code: 'EFFECT_UNSUPPORTED',
        message: `Effect 类型没有执行实现：${String((effect as { type: unknown }).type)}`,
      },
      durationMs: 0,
    };
  } else {
    const authError = authorizeEffect(effect, context);
    if (authError) {
      outcome = authError;
    } else if (effect.type === 'INFER') {
      outcome = await executeInference(effect, context);
    } else if (effect.type === 'CALL') {
      outcome = await call(effect, context);
    } else {
      outcome = await callBatch(effect, context);
    }
  }

  recordEffectAudit({
    effect,
    context,
    outcome,
    startedAt,
    sink: onEffectExecuted,
  });
  return outcome;
}
