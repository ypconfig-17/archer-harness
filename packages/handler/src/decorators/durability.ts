/**
 * Archer Handler — 持久化与历史复用装饰器（withDurability）
 *
 * 负责历史结果复用（reused / unknown / suspended）、重试外环与结算提交，
 * 不依赖 Camp、权限或审批规则。
 */

import { ArcherError, canonicalJson, type Inference } from '@archer/contracts';
import {
  ExecutionSuspended,
  DraftBuilder,
  outcomeFromSettledEffect,
  recordEffectOutcomeDecision,
  type AgentOperation,
  type Decorator,
  type HandlerOutcome,
  type SessionEffectOutcome,
  type SessionState,
  type SuspensionReason,
} from '@archer/agent';
import {
  hasUnconsumedSteering,
  locateEffectInState,
  RetryAdmission,
  type SessionStore,
} from '../ports/session-store.js';
import type { HandlerContext } from '../types.js';

function emptyContext(state: SessionState): HandlerContext {
  return {
    agentId: state.agentId,
    turnId: state.activeTurnId ?? '',
    effectId: '',
    inferenceHistory: [],
    effectRequests: [],
    compactions: state.compactions,
    executeInference: async () => {
      throw new ArcherError('CONFLICT', '缺少模型记账端口');
    },
    commitCompaction: async () => {
      throw new ArcherError('CONFLICT', '缺少摘要提交端口');
    },
    signal: new AbortController().signal,
    now: () => Date.now(),
    inference: undefined as unknown as Inference,
    prepare: async () => {
      throw new ArcherError('CONFLICT', '缺少准备端口');
    },
    target: null,
    targetError: null,
    isStopping: () => false,
    snapshotState: state,
    snapshotRevision: state.executionRevision,
  };
}

export function withDurability(store: SessionStore): Decorator<HandlerContext> {
  const inFlightIds = new Set<string>();

  async function complete(operationId: string, outcome: SessionEffectOutcome, observing = false) {
    return store.transact<
      { readonly finishedAt: number; readonly state: SessionState } | SuspensionReason
    >((state, { decisionContext }) => {
      let basis = state;
      const locatedBefore = locateEffectInState(state, operationId);
      if (observing && locatedBefore?.effect.status === 'unknown') {
        // 只有受控观察获得确定结果才提交 observation 许可；UNKNOWN 不产生重试许可。
        if (outcome.status === 'unknown') return { kind: 'abort', result: 'unknown' };
        const builder = new DraftBuilder(state);
        builder.turn(locatedBefore.turn.turnId, {
          type: 'effect.resumed',
          data: {
            effectId: operationId,
            attempt: locatedBefore.effect.attempt,
            kind: 'observation',
            resumedAt: decisionContext.now,
          },
        });
        basis = builder.state;
        const observed = recordEffectOutcomeDecision(basis, operationId, outcome, decisionContext);
        if (!observed.ok) throw observed.error;
        for (const draft of observed.value.drafts) builder.add(draft);
        return {
          kind: 'commit',
          decision: builder.finish(),
          result: { finishedAt: decisionContext.now, state: builder.state },
        };
      }
      const decision = recordEffectOutcomeDecision(basis, operationId, outcome, decisionContext);
      if (!decision.ok) {
        if (decision.error.code === 'CONFLICT') {
          return { kind: 'abort', result: 'cancelled' };
        }
        throw decision.error;
      }
      const nextState = decision.value.state;
      const located = locateEffectInState(nextState, operationId);
      let finalResult:
        | { readonly finishedAt: number; readonly state: SessionState }
        | SuspensionReason;
      if (outcome.status === 'unknown') {
        finalResult = located?.effect.status === 'resumed' ? 'stale_basis' : 'unknown';
      } else if (located && (located.turn.cancel || located.turn.status === 'cancelling')) {
        finalResult = 'cancelled';
      } else if (
        located &&
        nextState.pendingSteering.some((item) => item.turnId === located.turn.turnId)
      ) {
        finalResult = 'stale_basis';
      } else {
        finalResult = { finishedAt: decisionContext.now, state: nextState };
      }
      return {
        kind: 'commit',
        decision: decision.value,
        result: finalResult,
      };
    });
  }

  async function execute(
    operation: AgentOperation,
    context: HandlerContext | undefined,
    run: (ctx: HandlerContext) => Promise<HandlerOutcome>,
  ): Promise<HandlerOutcome> {
    while (true) {
      const snap = await store.snapshot();
      const { state, admitted, stopping, fault } = snap;
      if (!admitted || fault || stopping || state.removed) {
        throw new ExecutionSuspended('stop');
      }
      if (state.activeTurnId !== operation.turnId) {
        throw new ExecutionSuspended('stop');
      }
      const turn = state.turns.get(operation.turnId);
      if (!turn) throw new ExecutionSuspended('stop');
      if (turn.cancel || turn.status === 'cancelling') {
        throw new ExecutionSuspended('cancelled');
      }
      const existing = turn.effects.find((candidate) => candidate.effectId === operation.id);
      if (hasUnconsumedSteering(state, turn.turnId, operation, existing !== undefined)) {
        throw new ExecutionSuspended('stale_basis');
      }
      if (inFlightIds.has(operation.id)) {
        throw new ExecutionSuspended('stop');
      }
      if (existing) {
        if (canonicalJson(existing.effect) !== canonicalJson(operation.input)) {
          throw new ArcherError('CONFLICT', `操作 ${operation.id} 与已提交意图不匹配`);
        }
        const reused = outcomeFromSettledEffect(existing);
        if (reused) {
          return { ...reused, committedState: state };
        }
        if (
          (existing.status === 'unknown' || existing.status === 'started') &&
          operation.input.type !== 'CALL'
        ) {
          throw new ExecutionSuspended('unknown');
        }
        if (existing.status === 'suspended') {
          throw new ExecutionSuspended('wait');
        }
      }

      const baseContext: HandlerContext = {
        ...(context ?? emptyContext(state)),
        recovering:
          existing?.observing === true ||
          existing?.status === 'unknown' ||
          existing?.status === 'started',
        snapshotState: state,
        snapshotRevision: state.executionRevision,
      };

      inFlightIds.add(operation.id);
      try {
        const outcome = await run(baseContext);
        const committed = await complete(operation.id, outcome, baseContext.recovering);
        if (typeof committed === 'string') throw new ExecutionSuspended(committed);
        return { ...outcome, finishedAt: committed.finishedAt, committedState: committed.state };
      } catch (error) {
        if (error instanceof RetryAdmission) continue;
        throw error;
      } finally {
        inFlightIds.delete(operation.id);
      }
    }
  }

  return (next) => ({
    infer: (operation, context) => execute(operation, context, (ctx) => next.infer(operation, ctx)),
    call: (operation, context) => execute(operation, context, (ctx) => next.call(operation, ctx)),
  });
}
