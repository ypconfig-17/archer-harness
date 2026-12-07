/**
 * Archer Handler — 人工交互与命令审批装饰器（withHumanInteraction）
 *
 * 在能力准入之前识别人工交互与 Shell 审批需求，
 * 通过 `SessionStore.transact` 原子提交 `plannedFacts + effect.suspended` 并挂起。
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  DraftBuilder,
  ExecutionSuspended,
  isEffectPending,
  suspendEffectDecision,
  type AgentOperation,
  type Decorator,
  type SessionState,
} from '@archer/agent';
import { automaticallyApproved } from '../call/command-approval.js';
import { canSuspendHumanInteraction } from '../call/human-interaction.js';
import { hasUnconsumedSteering, RetryAdmission, type SessionStore } from '../ports/session-store.js';
import type { HandlerContext } from '../types.js';

const SUSPEND_TTL_MS = 24 * 60 * 60 * 1000;

function requiresCommandApproval(
  operation: AgentOperation,
  context: HandlerContext,
  state: SessionState | undefined,
): boolean {
  const effect = operation.input;
  if (effect.type !== 'CALL' || context.targetError || context.target?.metadata.execution !== 'shell') {
    return false;
  }
  const turn = state?.turns.get(operation.turnId);
  const existing = turn?.effects.find((item) => item.effectId === operation.id);
  const allowShell = turn?.allowShell ?? context.allowShell === true;
  if (!allowShell || existing?.commandApproved) return false;
  if (turn?.commandMode === 'full') return false;
  if (turn?.commandMode === 'auto' && automaticallyApproved(effect.input, process.platform)) {
    return false;
  }
  return true;
}

export function withHumanInteraction(
  store: SessionStore,
  clock: () => number,
): Decorator<HandlerContext> {
  return (next) => ({
    infer: (operation, context) => next.infer(operation, context),
    async call(operation, context) {
      if (!context) return next.call(operation, context);
      const waitsForHuman = canSuspendHumanInteraction(operation.input, context);
      const needsApproval = requiresCommandApproval(operation, context, context.snapshotState);
      if (!waitsForHuman && !needsApproval) {
        return next.call(operation, context);
      }

      const txResult = await store.transact<
        | { readonly status: 'retry' }
        | { readonly status: 'suspended'; readonly reason: 'wait' | 'cancelled' | 'stale_basis' | 'stop' }
      >((latestState, { now }) => {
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
        // 准备期间授权/执行配置发生变更时释放资源并重试，避免基于过期配置提交审批挂起。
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
        const myIndex = latestExisting
          ? latestTurn.effects.findIndex((item) => item.effectId === operation.id)
          : latestTurn.effects.length;
        if (myIndex > 0 && latestTurn.effects.slice(0, myIndex).some(isEffectPending)) {
          return { kind: 'abort', result: { status: 'suspended', reason: 'stop' } };
        }

        const builder = new DraftBuilder(latestState);
        if (!latestExisting) {
          for (const draft of operation.plannedFacts) builder.add(draft);
        }
        const hash = createHash('sha256').update(randomBytes(32)).digest('hex');
        const suspendDecision = suspendEffectDecision(
          builder.state,
          operation.id,
          hash,
          now + SUSPEND_TTL_MS,
          { now: clock() },
        );
        if (!suspendDecision.ok) throw suspendDecision.error;
        for (const draft of suspendDecision.value.drafts) builder.add(draft);
        return {
          kind: 'commit',
          decision: builder.finish(),
          result: { status: 'suspended', reason: 'wait' },
        };
      });

      if (txResult.status === 'retry') throw new RetryAdmission();
      throw new ExecutionSuspended(txResult.reason);
    },
  });
}
