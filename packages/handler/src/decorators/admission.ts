/**
 * Archer Handler — 执行准入装饰器（withAdmission）
 *
 * 在权限校验与真实 I/O 之前，通过 `SessionStore.transact` 原子重验
 * `executionRevision`、取消与 `steer` 基线，并提交 `plannedFacts + effect.started`。
 */

import { ArcherError } from '@archer/contracts';
import {
  beginEffectDecision,
  DraftBuilder,
  ExecutionSuspended,
  isEffectPending,
  type AgentOperation,
  type Decorator,
  type HandlerOutcome,
  type SessionEffect,
  type SessionState,
  type SessionTurn,
  type SuspensionReason,
} from '@archer/agent';
import { committedHistory } from '../context/history.js';
import {
  hasUnconsumedSteering,
  RetryAdmission,
  type SessionStore,
} from '../ports/session-store.js';
import type { HandlerContext } from '../types.js';

function isConcurrentSafeReadEffect(effect: SessionEffect, turn: SessionTurn): boolean {
  if (effect.effect.type !== 'CALL' || effect.effect.interaction) return false;
  const callEffect = effect.effect;
  const action = turn.plan?.actions.find(
    (item) =>
      (callEffect.toolCallId !== undefined && item.toolCallId === callEffect.toolCallId) ||
      (item.target.providerId === callEffect.target.providerId &&
        item.target.capabilityId === callEffect.target.capabilityId),
  );
  return action?.readOnly === true && !action.interaction;
}

function violatesExecutionBarrier(
  turn: SessionTurn,
  operation: AgentOperation,
  context: HandlerContext,
  alreadyCreated: boolean,
): boolean {
  const myIndex = alreadyCreated
    ? turn.effects.findIndex((item) => item.effectId === operation.id)
    : turn.effects.length;
  if (myIndex <= 0) return false;

  // 结合最新解析的 Camp ToolMetadata 与交互声明，不轻信过期规划快照。
  const selfConcurrentSafe =
    operation.input.type === 'CALL' &&
    !operation.input.interaction &&
    context.target?.metadata.execution === 'read' &&
    !context.target.metadata.serial &&
    context.target.metadata.interaction !== 'human';

  for (let i = 0; i < myIndex; i += 1) {
    const earlier = turn.effects[i]!;
    if (!isEffectPending(earlier)) continue;
    if (!selfConcurrentSafe) return true;
    if (earlier.status === 'suspended' || earlier.status === 'unknown') return true;
    if (!isConcurrentSafeReadEffect(earlier, turn)) return true;
  }
  return false;
}

export function withAdmission(store: SessionStore): Decorator<HandlerContext> {
  async function admit(
    operation: AgentOperation,
    context: HandlerContext | undefined,
    run: (ctx: HandlerContext) => Promise<HandlerOutcome>,
  ) {
    if (!context) {
      throw new ArcherError('CONFLICT', '缺少准入前置上下文');
    }
    const txResult = await store.transact<
      | { readonly status: 'started'; readonly state: SessionState; readonly approved: boolean }
      | { readonly status: 'retry' }
      | { readonly status: 'suspended'; readonly reason: SuspensionReason }
    >((latestState, { decisionContext }) => {
      if (context.isStopping() || latestState.removed) {
        return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
      }
      const latestTurn = latestState.activeTurnId
        ? latestState.turns.get(latestState.activeTurnId)
        : undefined;
      if (!latestTurn || latestTurn.turnId !== operation.turnId) {
        return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
      }
      if (latestTurn.cancel || latestTurn.status === 'cancelling') {
        return { kind: 'abort', result: { status: 'suspended', reason: 'cancelled' } };
      }
      const latestExisting = latestTurn.effects.find((item) => item.effectId === operation.id);
      if (
        hasUnconsumedSteering(
          latestState,
          latestTurn.turnId,
          operation,
          latestExisting !== undefined,
        )
      ) {
        return { kind: 'abort', result: { status: 'suspended', reason: 'stale_basis' } };
      }
      if (
        context.snapshotRevision !== undefined &&
        context.snapshotRevision !== latestState.executionRevision
      ) {
        return { kind: 'abort', result: { status: 'retry' } };
      }
      if (
        latestExisting &&
        latestExisting.status !== 'created' &&
        latestExisting.status !== 'resumed'
      ) {
        return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
      }
      if (violatesExecutionBarrier(latestTurn, operation, context, latestExisting !== undefined)) {
        return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
      }

      const builder = new DraftBuilder(latestState);
      if (!latestExisting) {
        for (const draft of operation.plannedFacts) builder.add(draft);
      }

      const beginDecision = beginEffectDecision(builder.state, operation.id, decisionContext);
      if (!beginDecision.ok) {
        if (beginDecision.error.code === 'CONFLICT') {
          return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
        }
        throw beginDecision.error;
      }
      for (const draft of beginDecision.value.drafts) builder.add(draft);
      const committed = builder.finish();
      return {
        kind: 'commit',
        decision: committed,
        result: {
          status: 'started',
          state: committed.state,
          approved: latestExisting?.commandApproved === true,
        },
      };
    });

    if (txResult.status === 'retry') throw new RetryAdmission();
    if (txResult.status === 'suspended') throw new ExecutionSuspended(txResult.reason);

    const historySnap = committedHistory(txResult.state);
    const turn = txResult.state.turns.get(operation.turnId);
    const effect = turn?.effects.find((item) => item.effectId === operation.id);
    const admittedContext: HandlerContext = {
      ...context,
      history: historySnap.history,
      executionFacts: historySnap.facts,
      tokenBudget: turn?.limits.tokenBudget,
      inferenceHistory: turn?.effects.flatMap((item) => item.inferenceRequests) ?? [],
      effectRequests: effect?.inferenceRequests ?? [],
      compactions: txResult.state.compactions,
      allowShell: turn?.allowShell === true,
      workspace: txResult.state.workspace,
      admittedEffect: operation.input,
      commandApproved: txResult.approved,
    };
    return run(admittedContext);
  }

  return (next) => ({
    infer: (operation, context) =>
      admit(operation, context, (ctx) => next.infer(operation, ctx)),
    call: (operation, context) =>
      admit(operation, context, (ctx) => next.call(operation, ctx)),
  });
}
