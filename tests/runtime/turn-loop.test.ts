/**
 * 5 步线性状态机循环（runTurnLoop）专项测试：
 * - 验证 PREPARE → INFER → CALL → INFER → DONE 标准流转
 * - 验证崩溃恢复时 op.status === 'COMPLETED' 直接复用 outcome，绝不重复执行 execute()
 * - 验证 WAITING / UNKNOWN 状态正确终止循环
 */

import { describe, expect, it, vi } from 'vitest';
import {
  runTurnLoop,
  type LoopAgentState,
  type TurnLoopJournal,
  type TurnLoopKernel,
  type TurnOperation,
} from '@archer/runtime';

interface MockContext {
  readonly steps: string[];
}

type MockState = LoopAgentState<MockContext, string>;
type MockCommand = { readonly type: 'DO_PREPARE' | 'DO_INFER' | 'DO_CALL' | 'FINISH' };
type MockOutcome = { readonly kind: string; readonly value: string };
type MockEvent = { readonly type: string; readonly outcome: MockOutcome };

const kernel: TurnLoopKernel<MockState, MockCommand, MockEvent> = {
  decide(state) {
    if (state.phase === 'PREPARE') return { type: 'DO_PREPARE' };
    if (state.phase === 'INFER') return { type: 'DO_INFER' };
    if (state.phase === 'CALL') return { type: 'DO_CALL' };
    return { type: 'FINISH' };
  },
  reduce(state, event) {
    const steps = [...state.context.steps, `${event.type}:${event.outcome.value}`];
    if (event.outcome.kind === 'prepared') {
      return { ...state, revision: state.revision + 1, phase: 'INFER', context: { steps } };
    }
    if (event.outcome.kind === 'need_call') {
      return {
        ...state,
        revision: state.revision + 1,
        phase: 'CALL',
        pendingCalls: [event.outcome.value],
        context: { steps },
      };
    }
    if (event.outcome.kind === 'called') {
      return {
        ...state,
        revision: state.revision + 1,
        phase: 'INFER',
        pendingCalls: [],
        context: { steps },
      };
    }
    if (event.outcome.kind === 'wait') {
      return { ...state, revision: state.revision + 1, phase: 'WAIT', context: { steps } };
    }
    if (event.outcome.kind === 'unknown') {
      return { ...state, revision: state.revision + 1, phase: 'UNKNOWN', context: { steps } };
    }
    return { ...state, revision: state.revision + 1, phase: 'DONE', context: { steps } };
  },
};

describe('5 步线性 TurnLoop', () => {
  it('按 PREPARE → INFER → CALL → INFER → DONE 线性推进状态并递增 revision', async () => {
    let opSeq = 0;
    const initialState: MockState = {
      sessionId: 's-1',
      revision: 0,
      phase: 'PREPARE',
      context: { steps: [] },
      pendingCalls: [],
    };

    const journal: TurnLoopJournal<MockState, MockCommand, MockOutcome, MockEvent> = {
      replay: async () => initialState,
      prepareOrRecover: async (_sessionId, _revision, command) => ({
        id: `op-${++opSeq}`,
        status: 'PENDING',
        command,
      }),
      commitOutcome: async (opId, outcome) => ({
        type: opId,
        outcome,
      }),
    };

    let inferCount = 0;
    const execute = vi.fn(
      async (op: TurnOperation<MockCommand, MockOutcome>): Promise<MockOutcome> => {
        if (op.command.type === 'DO_PREPARE') return { kind: 'prepared', value: 'ctx' };
        if (op.command.type === 'DO_CALL') return { kind: 'called', value: 'tool-ok' };
        inferCount += 1;
        return inferCount === 1
          ? { kind: 'need_call', value: 'read_file' }
          : { kind: 'done', value: 'final-answer' };
      },
    );

    const finalState = await runTurnLoop({
      sessionId: 's-1',
      kernel,
      journal,
      execute,
    });

    expect(finalState.phase).toBe('DONE');
    expect(finalState.revision).toBe(4);
    expect(execute).toHaveBeenCalledTimes(4);
    expect(finalState.context.steps).toEqual([
      'op-1:ctx',
      'op-2:read_file',
      'op-3:tool-ok',
      'op-4:final-answer',
    ]);
  });

  it('崩溃恢复时若 op.status === COMPLETED，直接复用 outcome 不再调用 execute', async () => {
    const recoveredState: MockState = {
      sessionId: 's-recover',
      revision: 2,
      phase: 'CALL',
      context: { steps: ['op-1:ctx', 'op-2:remember'] },
      pendingCalls: ['remember'],
    };

    const journal: TurnLoopJournal<MockState, MockCommand, MockOutcome, MockEvent> = {
      replay: async () => recoveredState,
      prepareOrRecover: async (_sessionId, _revision, command) => {
        if (command.type === 'DO_CALL') {
          return {
            id: 'op-3',
            status: 'COMPLETED',
            command,
            outcome: { kind: 'called', value: 'skipped-cached' },
          };
        }
        return { id: 'op-4', status: 'PENDING', command };
      },
      commitOutcome: async (opId, outcome) => ({ type: opId, outcome }),
    };

    const execute = vi.fn(
      async (op: TurnOperation<MockCommand, MockOutcome>): Promise<MockOutcome> => {
        if (op.command.type === 'DO_CALL') {
          throw new Error('Must not re-execute completed operation');
        }
        return { kind: 'done', value: 'resumed-done' };
      },
    );

    const finalState = await runTurnLoop({
      sessionId: 's-recover',
      kernel,
      journal,
      execute,
    });

    expect(finalState.phase).toBe('DONE');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(finalState.context.steps).toEqual([
      'op-1:ctx',
      'op-2:remember',
      'op-3:skipped-cached',
      'op-4:resumed-done',
    ]);
  });

  it('遇到 WAITING 或 UNKNOWN 时立即退出循环，不继续推进', async () => {
    const waitingJournal: TurnLoopJournal<MockState, MockCommand, MockOutcome, MockEvent> = {
      replay: async () => ({
        sessionId: 's-wait',
        revision: 1,
        phase: 'CALL',
        context: { steps: [] },
        pendingCalls: ['ask_human'],
      }),
      prepareOrRecover: async (_s, _r, command) => ({
        id: 'op-wait',
        status: 'WAITING',
        command,
      }),
      commitOutcome: async () => {
        throw new Error('Should not commit while waiting');
      },
    };
    const execute = vi.fn();

    const waitState = await runTurnLoop({
      sessionId: 's-wait',
      kernel,
      journal: waitingJournal,
      execute,
    });
    expect(waitState.phase).toBe('CALL');
    expect(execute).not.toHaveBeenCalled();

    const unknownJournal: TurnLoopJournal<MockState, MockCommand, MockOutcome, MockEvent> = {
      replay: async () => ({
        sessionId: 's-unk',
        revision: 1,
        phase: 'CALL',
        context: { steps: [] },
        pendingCalls: ['write_file'],
      }),
      prepareOrRecover: async (_s, _r, command) => ({
        id: 'op-unk',
        status: 'UNKNOWN',
        command,
      }),
      commitOutcome: async () => {
        throw new Error('Should not commit while unknown');
      },
    };

    const unkState = await runTurnLoop({
      sessionId: 's-unk',
      kernel,
      journal: unknownJournal,
      execute,
    });
    expect(unkState.phase).toBe('CALL');
    expect(execute).not.toHaveBeenCalled();
  });
});
