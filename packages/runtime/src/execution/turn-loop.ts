/**
 * Archer Runtime — 5 步线性状态机循环（TurnLoop）与命令队列循环（CommandLoop）
 *
 * 彻底取代 Generator / 代数效应壳，以显式 while 循环驱动：
 * 1. decide(state) → Command
 * 2. journal.prepareOrRecover(sessionId, revision, command) → Operation
 * 3. COMPLETED 复用 outcome，否则 execute(op, state)
 * 4. journal.commitOutcome(op.id, outcome) → Event
 * 5. reduce(state, event) → nextState
 */

import type { SessionCommand } from '@archer/agent';

export type TurnPhase = 'PREPARE' | 'INFER' | 'CALL' | 'WAIT' | 'DONE' | 'UNKNOWN';
export type OperationStatus = 'PENDING' | 'COMPLETED' | 'WAITING' | 'UNKNOWN';

export interface LoopAgentState<TContext = unknown, TPendingCall = unknown> {
  readonly sessionId: string;
  readonly revision: number;
  readonly phase: TurnPhase;
  readonly context: TContext;
  readonly pendingCalls: readonly TPendingCall[];
}

export interface TurnOperation<TCommand, TOutcome> {
  readonly id: string;
  readonly status: OperationStatus;
  readonly command: TCommand;
  readonly outcome?: TOutcome;
}

export interface TurnLoopKernel<
  TState extends LoopAgentState,
  TCommand,
  TEvent,
> {
  decide(state: TState): TCommand;
  reduce(state: TState, event: TEvent): TState;
}

export interface TurnLoopJournal<
  TState extends LoopAgentState,
  TCommand,
  TOutcome,
  TEvent,
> {
  replay(sessionId: string): Promise<TState>;
  prepareOrRecover(
    sessionId: string,
    revision: number,
    command: TCommand,
  ): Promise<TurnOperation<TCommand, TOutcome>>;
  commitOutcome(operationId: string, outcome: TOutcome): Promise<TEvent>;
}

export interface RunTurnLoopOptions<
  TState extends LoopAgentState,
  TCommand,
  TOutcome,
  TEvent,
> {
  readonly sessionId: string;
  readonly kernel: TurnLoopKernel<TState, TCommand, TEvent>;
  readonly journal: TurnLoopJournal<TState, TCommand, TOutcome, TEvent>;
  readonly execute: (
    op: TurnOperation<TCommand, TOutcome>,
    state: TState,
  ) => Promise<TOutcome | null>;
  readonly signal?: AbortSignal;
}

const TERMINAL_OR_SUSPENDED_PHASES = new Set<TurnPhase>(['DONE', 'WAIT', 'UNKNOWN']);

/**
 * 5 步线性状态机主循环：
 * 1. command = kernel.decide(state)
 * 2. op = await journal.prepareOrRecover(sessionId, state.revision, command)
 * 3. outcome = op.status === 'COMPLETED' && op.outcome ? op.outcome : await execute(op, state)
 * 4. event = await journal.commitOutcome(op.id, outcome)
 * 5. state = kernel.reduce(state, event)
 */
export async function runTurnLoop<
  TState extends LoopAgentState,
  TCommand,
  TOutcome,
  TEvent,
>(options: RunTurnLoopOptions<TState, TCommand, TOutcome, TEvent>): Promise<TState> {
  const { sessionId, kernel, journal, execute, signal } = options;
  let state = await journal.replay(sessionId);

  while (!TERMINAL_OR_SUSPENDED_PHASES.has(state.phase)) {
    if (signal?.aborted) break;

    // Step 1: 纯函数状态机决策下一步意图
    const command = kernel.decide(state);

    // Step 2: 提交先于执行（或崩溃恢复已有操作）
    const op = await journal.prepareOrRecover(sessionId, state.revision, command);
    if (op.status === 'WAITING' || op.status === 'UNKNOWN') {
      break;
    }

    // Step 3: 已完成直接复用 outcome，否则执行外部能力
    const outcome =
      op.status === 'COMPLETED' && op.outcome !== undefined
        ? op.outcome
        : await execute(op, state);

    if (outcome === null) {
      break;
    }

    // Step 4: 持久化执行结果
    const event = await journal.commitOutcome(op.id, outcome);

    // Step 5: 纯函数折叠事件推进状态
    state = kernel.reduce(state, event);
  }

  return state;
}

/**
 * 显式 FIFO 命令队列循环（用于 SessionRuntime 驱动已提交 SessionCommand）。
 */
export async function runCommandLoop(
  initialCommands: readonly SessionCommand[],
  execute: (command: SessionCommand) => Promise<readonly SessionCommand[]>,
): Promise<void> {
  if (initialCommands.length === 0) return;
  const pending: SessionCommand[] = [...initialCommands];
  while (pending.length > 0) {
    const command = pending.shift()!;
    const followups = await execute(command);
    if (followups.length > 0) {
      pending.push(...followups);
    }
  }
}
