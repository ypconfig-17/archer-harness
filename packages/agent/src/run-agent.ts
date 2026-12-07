/**
 * Archer Agent — 纯计算主循环 runAgent() 与可重建计算投影 Computation
 *
 * 将“下一步推理还是调用工具”的纯计算从 Runtime 执行细节中完全剥离：
 * - runAgent() 不访问 Journal、Camp、会话锁或系统时钟
 * - Computation 始终可由已提交的 SessionState 确定性重建（Seek 直达未完成位置）
 * - 外部中断（WAIT / UNKNOWN / CANCELLED / STALE_BASIS）通过受控控制流由外层宿主处理
 */

import type {
  AgentDraft,
  CallBatchEffect,
  CallEffect,
  ErrorData,
  InferEffect,
} from '@archer/contracts';
import { isTerminalTurnStatus } from '@archer/contracts';
import type { AgentOperation, Handler } from './handler.js';
import { ExecutionSuspended } from './handler.js';
import { applySessionPolicy } from './policies/function-call.js';
import type { PromptFrame } from './prompt/types.js';
import {
  DraftBuilder,
  outcomeFromSettledEffect,
  requireTurn,
  type SessionContext,
  type SessionEffectOutcome,
} from './session-decision.js';
import type { SessionState } from './session.js';
import { lastEffectOf, pendingEffectsOf } from './session.js';

export interface TurnResult {
  readonly status: 'completed' | 'failed';
  readonly summary?: string;
  readonly stopReason?: 'done' | 'respond';
  readonly error?: ErrorData;
  /** 终结本 Turn 时由纯计算产生的事件草稿（含最终消息与 turn.completed/turn.failed）。 */
  readonly drafts: readonly AgentDraft[];
}

export interface AgentComputation {
  readonly turnId: string;
  readonly state: SessionState;
  readonly context: SessionContext;
  readonly pendingOperations: readonly AgentOperation[];
  readonly waitingReason?: 'wait' | 'unknown';
  readonly completion: TurnResult | null;
}

export interface RunAgentOptions {
  /** 持久化运行环境传入：读取权威 SessionStore 状态，避免并发或外部事实期间使用过期状态。 */
  readonly readAuthoritativeState?: () => Promise<SessionState>;
  /** 运行时并发度上限（默认 1 串行；第二阶段开启受限读读并发）。 */
  readonly maxConcurrency?: number;
  /** 运行时并发资格判定（如安全、独立、无交互的只读工具）；缺省全部作为独占屏障。 */
  readonly isConcurrentRead?: (operation: AgentOperation) => boolean;
}

function extractStep(
  turnId: string,
  nextState: SessionState,
  drafts: readonly AgentDraft[],
  context: SessionContext,
): AgentComputation {
  const pendingOperations: AgentOperation[] = [];
  for (const draft of drafts) {
    if (draft.scope !== 'turn' || draft.turnId !== turnId) continue;
    if (draft.event.type === 'effect.created') {
      pendingOperations.push({
        id: draft.event.data.effectId,
        turnId,
        input: draft.event.data.effect,
        plannedFacts: drafts,
      });
    } else if (draft.event.type === 'turn.completed') {
      return {
        turnId,
        state: nextState,
        context,
        pendingOperations: [],
        completion: {
          status: 'completed',
          ...(draft.event.data.summary !== undefined ? { summary: draft.event.data.summary } : {}),
          stopReason: draft.event.data.stopReason,
          drafts,
        },
      };
    } else if (draft.event.type === 'turn.failed') {
      return {
        turnId,
        state: nextState,
        context,
        pendingOperations: [],
        completion: {
          status: 'failed',
          error: draft.event.data.error,
          drafts,
        },
      };
    }
  }

  return {
    turnId,
    state: nextState,
    context,
    pendingOperations,
    completion: null,
  };
}

/**
 * 从已提交的 SessionState 重建当前 Turn 的计算进度（Seek）：
 * - 若存在未完成的 created / resumed / suspended Effect，直接从该操作继续；
 * - 若最后一条 Effect 已完成但尚未产生下一步（崩溃于提交结果与下一步之间），纯计算推导出下一步。
 */
export function buildAgentComputation(
  state: SessionState,
  turnId: string,
  context: SessionContext,
  promptFrame?: PromptFrame,
): AgentComputation {
  const turn = requireTurn(state, turnId);
  if (isTerminalTurnStatus(turn.status)) {
    return {
      turnId,
      state,
      context,
      pendingOperations: [],
      completion:
        turn.status === 'completed'
          ? {
              status: 'completed',
              ...(turn.summary !== undefined ? { summary: turn.summary } : {}),
              ...(turn.stopReason !== undefined ? { stopReason: turn.stopReason } : {}),
              drafts: [],
            }
          : {
              status: 'failed',
              error: turn.error ?? { code: 'TURN_FAILED', message: 'Turn 已结束' },
              drafts: [],
            },
    };
  }

  if (turn.effects.length === 0) {
    if (!promptFrame) {
      throw new Error(`Turn ${turnId} 缺少初始 Effect 且未提供 PromptFrame`);
    }
    const builder = new DraftBuilder(state);
    applySessionPolicy(builder, { kind: 'turn.started', turnId, promptFrame }, context);
    const decision = builder.finish();
    return extractStep(turnId, decision.state, decision.drafts, context);
  }

  const pending = pendingEffectsOf(turn);
  if (pending.length > 0) {
    if (pending.some((item) => item.status === 'started' || item.status === 'unknown')) {
      return {
        turnId,
        state,
        context,
        pendingOperations: [],
        waitingReason: 'unknown',
        completion: null,
      };
    }
    if (pending.some((item) => item.status === 'suspended')) {
      return {
        turnId,
        state,
        context,
        pendingOperations: [],
        waitingReason: 'wait',
        completion: null,
      };
    }
    const executable = pending.filter(
      (item) => item.status === 'created' || item.status === 'resumed',
    );
    return {
      turnId,
      state,
      context,
      pendingOperations: executable.map((item) => ({
        id: item.effectId,
        turnId,
        input: item.effect,
        plannedFacts: [],
      })),
      completion: null,
    };
  }

  const last = lastEffectOf(turn);
  const settled = last ? outcomeFromSettledEffect(last) : null;
  if (!settled || !last) {
    return {
      turnId,
      state,
      context,
      pendingOperations: [],
      completion: null,
    };
  }

  // 结算事实固定下一步计算的时间，重启后的时钟不会改变计算结果。
  const settledContext = { ...context, now: settled.finishedAt ?? context.now };
  const builder = new DraftBuilder(state);
  applySessionPolicy(
    builder,
    { kind: 'effect.settled', turnId, effectId: last.effectId, outcome: settled },
    settledContext,
  );
  const decision = builder.finish();
  return extractStep(turnId, decision.state, decision.drafts, settledContext);
}

/** 将一次非持久化 Handler 的执行结论折叠进本地 SessionState，交由 buildAgentComputation 统一推进。 */
function foldOutcomeToState(
  state: SessionState,
  turnId: string,
  operationId: string,
  outcome: SessionEffectOutcome,
  now: number,
): SessionState {
  if (outcome.status === 'unknown') {
    throw new Error('未知结果不能直接推进纯计算，应由执行边界挂起对账');
  }

  const builder = new DraftBuilder(state);
  const turn = requireTurn(builder.state, turnId);
  const effect = turn.effects.find((item) => item.effectId === operationId);
  if (!effect) {
    throw new Error(`未找到待结算操作：${operationId}`);
  }

  if (effect.status === 'created' || effect.status === 'resumed' || effect.status === 'suspended') {
    builder.turn(turnId, {
      type: 'effect.started',
      data: {
        effectId: operationId,
        effectType: effect.effect.type,
        attempt: effect.attempt + 1,
        startedAt: now,
      },
    });
  }

  if (outcome.status === 'completed') {
    if (
      effect.effect.type === 'INFER' &&
      !effect.inferenceRequests.some((req) => req.purpose === 'agent' && req.status === 'completed')
    ) {
      const requestId = `${operationId}:request:${effect.inferenceRequests.length + 1}`;
      const inferResult = outcome.result as import('@archer/contracts').InferResult;
      builder.turn(turnId, {
        type: 'inference.requested',
        data: {
          effectId: operationId,
          requestId,
          purpose: 'agent',
          request: effect.effect,
          requestedAt: now,
        },
      });
      builder.turn(turnId, {
        type: 'inference.responded',
        data: {
          effectId: operationId,
          requestId,
          result: inferResult,
          respondedAt: now,
        },
      });
    }
    builder.turn(turnId, {
      type: 'effect.completed',
      data: {
        effectId: operationId,
        effectType: effect.effect.type,
        result: outcome.result,
        durationMs: outcome.durationMs,
        finishedAt: now,
      } as import('@archer/contracts').TurnPayload<'effect.completed'>,
    });
  } else if (outcome.status === 'failed') {
    builder.turn(turnId, {
      type: 'effect.failed',
      data: {
        effectId: operationId,
        effectType: effect.effect.type,
        error: outcome.error,
        ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
        finishedAt: now,
      },
    });
  } else {
    builder.turn(turnId, {
      type: 'effect.cancelled',
      data: {
        effectId: operationId,
        reason: outcome.reason,
        finishedAt: now,
      },
    });
  }

  return builder.finish().state;
}

const SUSPENSION_PRIORITY: Record<import('./handler.js').SuspensionReason, number> = {
  stop: 5,
  cancelled: 4,
  stale_basis: 3,
  unknown: 2,
  wait: 1,
};

async function dispatchOne<TContext>(
  operation: AgentOperation,
  handler: Handler<TContext>,
): Promise<import('./handler.js').HandlerOutcome> {
  return operation.input.type === 'INFER'
    ? handler.infer(operation as AgentOperation<InferEffect>)
    : handler.call(operation as AgentOperation<CallEffect | CallBatchEffect>);
}

async function runSliceWithLimit<TContext>(
  slice: readonly AgentOperation[],
  limit: number,
  handler: Handler<TContext>,
): Promise<import('./handler.js').HandlerOutcome[]> {
  const results = new Array<import('./handler.js').HandlerOutcome>(slice.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError: unknown = null;
  let suspended: ExecutionSuspended | null = null;

  const workerCount = Math.min(Math.max(1, limit), slice.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!aborted) {
        const index = nextIndex;
        if (index >= slice.length) return;
        nextIndex += 1;
        try {
          results[index] = await dispatchOne(slice[index]!, handler);
        } catch (error) {
          aborted = true;
          if (error instanceof ExecutionSuspended) {
            if (
              !suspended ||
              SUSPENSION_PRIORITY[error.reason] > SUSPENSION_PRIORITY[suspended.reason]
            ) {
              suspended = error;
            }
          } else if (firstError === null) {
            firstError = error;
          }
        }
      }
    }),
  );

  if (firstError !== null) throw firstError;
  if (suspended) throw suspended;
  return results;
}

async function runOperations<TContext>(
  operations: readonly AgentOperation[],
  handler: Handler<TContext>,
  maxConcurrency: number,
  isConcurrentRead: (operation: AgentOperation) => boolean,
): Promise<readonly import('./handler.js').HandlerOutcome[]> {
  const outcomes: import('./handler.js').HandlerOutcome[] = [];
  let cursor = 0;

  while (cursor < operations.length) {
    const first = operations[cursor]!;
    if (maxConcurrency <= 1 || !isConcurrentRead(first)) {
      outcomes.push(await dispatchOne(first, handler));
      cursor += 1;
      continue;
    }

    const slice: AgentOperation[] = [first];
    while (
      cursor + slice.length < operations.length &&
      isConcurrentRead(operations[cursor + slice.length]!)
    ) {
      slice.push(operations[cursor + slice.length]!);
    }

    const sliceOutcomes = await runSliceWithLimit(slice, maxConcurrency, handler);
    outcomes.push(...sliceOutcomes);
    cursor += slice.length;
  }

  return outcomes;
}

async function advanceComputationState(
  computation: AgentComputation,
  operations: readonly AgentOperation[],
  outcomes: readonly import('./handler.js').HandlerOutcome[],
  readAuthoritativeState?: () => Promise<SessionState>,
): Promise<SessionState> {
  if (readAuthoritativeState) {
    return readAuthoritativeState();
  }
  if (operations.length === 1 && outcomes[0]?.committedState) {
    return outcomes[0].committedState;
  }
  return operations.reduce(
    (acc, operation, index) =>
      foldOutcomeToState(
        acc,
        computation.turnId,
        operation.id,
        outcomes[index]!,
        outcomes[index]!.finishedAt ?? computation.context.now,
      ),
    computation.state,
  );
}

/**
 * 纯 Agent 计算主循环：只表达推理与工具调用推进，不感知持久化、锁、资源借用或恢复细节。
 * 可直接搭配 Mock Handler、内存 Handler 或 Durable Handler 运行同一套业务计算规则。
 */
export async function runAgent<TContext = unknown>(
  initial: AgentComputation,
  handler: Handler<TContext>,
  options: RunAgentOptions = {},
): Promise<TurnResult> {
  let computation = initial;

  while (true) {
    if (computation.completion) {
      return computation.completion;
    }
    if (computation.waitingReason) {
      throw new ExecutionSuspended(computation.waitingReason);
    }

    const operations = computation.pendingOperations;
    if (operations.length === 0) {
      throw new Error(`Turn ${computation.turnId} 既未完成也无待执行操作`);
    }

    const outcomes = await runOperations(
      operations,
      handler,
      options.maxConcurrency ?? 1,
      options.isConcurrentRead ?? (() => false),
    );
    const nextState = await advanceComputationState(
      computation,
      operations,
      outcomes,
      options.readAuthoritativeState,
    );
    computation = buildAgentComputation(nextState, computation.turnId, computation.context);
  }
}
