/**
 * Archer Handler — 进程内执行上下文、能力目标与核心边界类型
 *
 * 所有类型均为进程内运行时协议，不直接写入持久化日志或远程载荷。
 */

import type {
  FileAccess,
  CapabilityRef,
  InferEffect,
  InferResult,
  Inference,
  InferenceChunk,
  JsonValue,
  KernelError,
  OperationContext,
  OperationModelContext,
  Preparation,
  ToolMetadata,
  Workspace,
} from '@archer/contracts';
import type { SessionCompaction, SessionInferenceRequest } from '@archer/agent';
import type { ExecutionFact } from './context/execution-reference.js';

export type { EffectExecutionRecord } from '@archer/contracts';

/** 本次 CALL 的固定 Provider 实现，函数引用仅存在于进程内。 */
export interface EffectTarget {
  readonly ref: CapabilityRef;
  readonly metadata: ToolMetadata;
  readonly recover?: import('@archer/contracts').Tool['recover'];
  readonly invoke: (input: JsonValue, context: OperationContext) => JsonValue | Promise<JsonValue>;
}

/** 提交确认失败不能降级为 Provider 失败，否则会基于不确定事实继续推进。 */
export class ExecutionCommitError extends Error {
  constructor(cause: unknown) {
    super('Execution fact commit failed.', { cause });
  }
}

/** Handler 执行所需的进程内上下文，不进入事件载荷。 */
export interface HandlerContext {
  readonly recovering?: boolean;
  readonly delegate?: OperationContext['delegate'];
  readonly history?: import('@archer/contracts').HistoryReader;
  readonly executionFacts?: readonly ExecutionFact[];
  readonly tokenBudget?: number;
  readonly modelContext?: OperationModelContext;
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
  readonly files?: FileAccess;
  readonly workspace?: Workspace;
  readonly prepare: (request: Preparation) => Promise<JsonValue>;
  /** 可选结构化观测日志端口，用于记录装饰器执行异常。 */
  readonly logger?: DecoratorLogger;
  /** 外层 Durability 读取的历史快照基准，供内层事务重验版本。 */
  readonly snapshotState?: import('@archer/agent').SessionState;
  readonly snapshotRevision?: number;
  /** 准入提交后固定的原始意图与审批标志，不可被内层装饰器篡改。 */
  readonly admittedEffect?: import('@archer/contracts').Effect;
  readonly commandApproved?: boolean;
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

export interface DecoratorLogger {
  warn(message: string, details?: Record<string, unknown>): void;
  error?(message: string, details?: Record<string, unknown>): void;
}
