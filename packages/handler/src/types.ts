/**
 * Archer Handler — 进程内执行上下文、能力目标与核心边界类型
 *
 * 所有类型均为进程内运行时协议，不直接写入持久化日志或远程载荷。
 */

import type {
  Effect,
  FileAccess,
  CapabilityRef,
  InferEffect,
  InferResult,
  Inference,
  InferenceChunk,
  JsonValue,
  KernelError,
  OperationContext,
  Preparation,
  ToolMetadata,
  Workspace,
} from '@archer/contracts';
import type {
  SessionCompaction,
  SessionEffectOutcome,
  SessionInferenceRequest,
} from '@archer/agent';
import type { DecoratorLogger, HandlerDecorator } from './decorator.js';
import type { CognitionGatePort } from './context/compaction-gate.js';
import type { ExecutionFact } from './context/execution-reference.js';

export type { EffectExecutionRecord } from '@archer/contracts';

/** 当前允许进入 Handler 执行的 Effect 类型；其余类型由执行器明确拒绝。 */
export type DispatchedEffectType = 'INFER' | 'CALL' | 'CALL_BATCH';

/** 判断 Effect 是否属于可执行分发类型。 */
export function isDispatchedEffect(
  effect: Effect,
): effect is Extract<Effect, { type: DispatchedEffectType }> {
  return effect.type === 'CALL' || effect.type === 'CALL_BATCH' || effect.type === 'INFER';
}

/** 本次 CALL 的固定 Provider 实现，函数引用仅存在于进程内。 */
export interface EffectTarget {
  readonly ref: CapabilityRef;
  readonly metadata: ToolMetadata;
  readonly invoke: (input: JsonValue, context: OperationContext) => JsonValue | Promise<JsonValue>;
}

/** 宿主的唯一日志提交端口；执行器不能绕过 Agent 串行锁写入存储。 */
export interface ExecutionJournal {
  begin(): Promise<boolean>;
  complete(outcome: SessionEffectOutcome): Promise<void>;
  suspend(): Promise<void>;
}

/** 提交确认失败不能降级为 Provider 失败，否则会基于不确定事实继续推进。 */
export class ExecutionCommitError extends Error {
  constructor(cause: unknown) {
    super('Execution fact commit failed.', { cause });
  }
}

/** Handler 执行所需的进程内上下文，不进入事件载荷。 */
export interface HandlerContext {
  readonly history?: import('@archer/contracts').HistoryReader;
  readonly executionFacts?: readonly ExecutionFact[];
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
  /** 可选认知门控端口（context.compact）；未挂载时静默降级。 */
  readonly cognition?: CognitionGatePort;
  /** 可选受约束 I/O 装饰器列表，由宿主装配并夹在安全边界之间执行。 */
  readonly decorators?: readonly HandlerDecorator[];
  /** 可选结构化观测日志端口，用于记录装饰器及异步反馈隔离异常。 */
  readonly logger?: DecoratorLogger;
  readonly target: EffectTarget | null;
  readonly targetError: KernelError | null;
  readonly batchTargets?: readonly (EffectTarget | null)[];
  readonly batchErrors?: readonly (KernelError | null)[];
  /**
   * Runtime 正在停止。停止期间的中止无法区分“未执行”与“已执行但结果未知”，
   * 返回 null 保留 started 状态，交给恢复流程判定。
   */
  readonly isStopping: () => boolean;
}

/** 一次 Effect 执行的结果；null 表示停止期间中止且结果未知，Runtime 不得提交完成事实。 */
export type EffectHandler = (
  effect: Effect,
  context: HandlerContext,
) => Promise<SessionEffectOutcome | null>;
