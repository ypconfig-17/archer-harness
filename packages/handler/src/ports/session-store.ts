/**
 * Archer Handler — 可信会话事务端口（SessionStore）与共享只读查询辅助
 *
 * Handler 定义所需的一致性快照与原子事务能力，Runtime 提供实现（依赖倒置）。
 */

import type { ErrorData } from '@archer/contracts';
import type {
  AgentOperation,
  SessionContext,
  SessionDecision,
  SessionEffect,
  SessionState,
  SessionTurn,
} from '@archer/agent';

export interface SessionSnapshot {
  readonly state: SessionState;
  readonly admitted: boolean;
  readonly stopping: boolean;
  readonly fault: ErrorData | null;
}

export type SessionTransaction<T> =
  | { readonly kind: 'abort'; readonly result: T }
  | {
      readonly kind: 'commit';
      readonly decision: SessionDecision;
      readonly result: T;
      readonly preparationAbortReason?: unknown;
    };

/** 会话层提供的最小一致性与原子事务端口，不承担能力解析或执行策略。 */
export interface SessionStore {
  snapshot(): Promise<SessionSnapshot>;
  transact<T>(
    run: (
      state: SessionState,
      ctx: { readonly now: number; readonly decisionContext: SessionContext },
    ) => SessionTransaction<T>,
  ): Promise<T>;
}

/** 锁外准备期间配置发生并发变更时，通知外层 `withDurability` 释放资源并重试。 */
export class RetryAdmission extends Error {
  constructor() {
    super('Execution revision changed during admission.');
    this.name = 'RetryAdmission';
  }
}

export function locateEffectInState(
  state: SessionState,
  effectId: string,
): { turn: SessionTurn; effect: SessionEffect } | null {
  for (const turn of state.turns.values()) {
    const effect = turn.effects.find((candidate) => candidate.effectId === effectId);
    if (effect) return { turn, effect };
  }
  return null;
}

export function hasUnconsumedSteering(
  state: SessionState,
  turnId: string,
  operation: AgentOperation,
  alreadyCreated: boolean,
): boolean {
  const consumedInOperation = new Set<string>();
  if (!alreadyCreated) {
    for (const draft of operation.plannedFacts) {
      if (draft.scope === 'agent' && draft.event.type === 'steering.consumed') {
        consumedInOperation.add(draft.event.data.inputId);
      }
    }
  }
  return state.pendingSteering.some(
    (item) => item.turnId === turnId && !consumedInOperation.has(item.inputId),
  );
}
