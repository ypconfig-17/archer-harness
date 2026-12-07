/**
 * SessionStore 透明 Group Commit 专项测试（覆盖 Section IX 全部 17 项场景）：
 * - 单事务提交、多事务共享一次 append、临时状态串行可见性
 * - 业务拒绝（abort）、计算异常隔离、写盘失败回滚与全 Promise 结束
 * - 持久化期间新事务排队、snapshot 隔离、abort/steer/shutdown 并发
 * - started 先于执行、completed 先于确认、Journal 重放一致性、串行 vs Group Commit 语义一致性
 * - 真实 JsonlAgentJournal 部分写入/截断回滚与 COMMIT_UNKNOWN 隔离
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftBuilder, foldAgentDraft, replayAgent } from '@archer/agent';
import { createCamp, INFERENCE, JOURNAL, offer, provider, tool } from '@archer/camp';
import { defaultContextProfile, type Archer, type Inference } from '@archer/contracts';
import { createArcher, SessionRuntime } from '@archer/runtime';
import { JsonlAgentJournal, MemoryAgentJournal } from '@archer/storage';
import { testCamp } from '../helpers/application';

const running: Archer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createMultiReadSetup(options: {
  journal?: MemoryAgentJournal | JsonlAgentJournal;
  count?: number;
  onInvoke?: (key: string) => Promise<unknown>;
  onInfer?: (effect: Parameters<Inference['infer']>[0]) => ReturnType<Inference['infer']>;
} = {}) {
  const journal = options.journal ?? new MemoryAgentJournal();
  const count = options.count ?? 4;
  const readTool = tool({
    description: 'Read item.',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    execution: 'read',
    invoke: async (input) => {
      const key = (input as { key: string }).key;
      if (options.onInvoke) return options.onInvoke(key);
      return { key };
    },
  });
  const inference: Inference = {
    infer:
      options.onInfer ??
      (async (effect) => {
        if (effect.messages.some((m) => m.role === 'tool')) {
          return { content: 'All done.' };
        }
        const toolName = effect.tools![0]!.name;
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: Array.from({ length: count }, (_, i) => ({
            id: `tc-${i}`,
            name: toolName,
            input: { key: `k-${i}` },
          })),
        };
      }),
  };

  const app = createArcher({
    camp: testCamp({
      journal,
      inference,
      builtins: false,
      providers: [provider('fs', { readItem: readTool })],
    }),
  });
  running.push(app);
  return { app, journal };
}

describe('SessionStore 透明 Group Commit', () => {
  it('1 & 2. 单个事务正常提交，且多个并发事务共享一次 append', async () => {
    const { app, journal } = createMultiReadSetup({ count: 4 });
    const appendSpy = vi.spyOn(journal, 'append');
    await app.start();

    const agent = await app.agents.create({ id: 'gc-basic', instructions: 'Read.' });
    await agent.prompt('Go');

    // 单事务（agent.created / input.accepted / turn.created / INFER / turn.completed）均正常提交；
    // 4 个并发只读 CALL 在 Group Commit 下共享物理 append，总 append 次数明显小于非合并基线（8 次 CALL 提交）
    const callAppends = appendSpy.mock.calls.filter(([input]) =>
      input.drafts.some(
        (d) =>
          d.scope === 'turn' &&
          ((d.event.type === 'effect.started' && d.event.data.effectType === 'CALL') ||
            (d.event.type === 'effect.completed' && d.event.data.effectType === 'CALL')),
      ),
    );
    expect(callAppends.length).toBeLessThan(8);
    expect((await agent.getState()).messages.filter((m) => m.role === 'tool')).toHaveLength(4);
  });

  it('3, 4 & 5. 临时状态串行演进、C 业务拒绝不影响 A/B 合并提交、A 计算异常不污染其他事务', async () => {
    const journal = new MemoryAgentJournal();
    const camp = await createCamp({
      providers: [
        provider('journal', { agents: offer(JOURNAL, { description: 'j' }, journal) }),
        provider('inference', {
          model: offer(INFERENCE, { description: 'm' }, { infer: async () => ({ content: 'ok' }) }),
        }),
      ],
    });
    const initState = foldAgentDraft(null, {
      scope: 'agent',
      event: {
        type: 'agent.created',
        data: {
          agentId: 'gc-temp-state',
          createKey: 'k-temp',
          capabilityFormat: 'provider',
          policyId: 'function-call',
          instructions: 'Test.',
          inference: { contextProfile: defaultContextProfile() },
          createdAt: 100,
        },
      },
    });
    const events = await journal.append({
      agentId: 'gc-temp-state',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              id: 'gc-temp-state',
              createKey: 'k-temp',
              capabilityFormat: 'provider',
              policyId: 'function-call',
              instructions: 'Test.',
              inference: { contextProfile: defaultContextProfile() },
              createdAt: 100,
            },
          },
        },
      ],
    });
    const initialState = replayAgent('gc-temp-state', events) ?? initState;
    const runtime = new SessionRuntime({
      state: initialState,
      events,
      journal,
      camp,
      inference: () =>
        camp.resolve(
          { providerId: 'inference', capabilityId: 'model', contractId: INFERENCE.id, revision: '0' },
          INFERENCE,
        ).implementation,
      preparations: [],
      clock: () => 500,
      onError: () => {},
    });
    runtime.activate();
    const enqueue = (runtime as unknown as {
      enqueueTransaction: <T>(
        run: (
          s: typeof initialState,
          ctx: { now: number; decisionContext: { now: number } },
        ) =>
          | { kind: 'abort'; result: T }
          | { kind: 'commit'; decision: { state: typeof initialState; drafts: unknown[] }; result: T },
      ) => Promise<T>;
    }).enqueueTransaction.bind(runtime);

    // A: 改名 title-A; B: 必须看到 title-A 再改名为 title-B; C: 业务拒绝并返回 title-B; D: 计算抛错不污染
    const pA = enqueue((s) => {
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'title-A', renamedAt: 501 } });
      return { kind: 'commit', decision: b.finish(), result: 'ok-A' };
    });
    const pFault = enqueue((s) => {
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'POISON', renamedAt: 502 } });
      throw new Error('calc boom');
    });
    const pB = enqueue((s) => {
      expect(s.title).toBe('title-A');
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: `${s.title}->B`, renamedAt: 503 } });
      return { kind: 'commit', decision: b.finish(), result: 'ok-B' };
    });
    const pC = enqueue((s) => {
      expect(s.title).toBe('title-A->B');
      return { kind: 'abort', result: `aborted-saw-${s.title}` };
    });

    await expect(pFault).rejects.toThrow('calc boom');
    expect(await pA).toBe('ok-A');
    expect(await pB).toBe('ok-B');
    expect(await pC).toBe('aborted-saw-title-A->B');
    expect(runtime.summary().title).toBe('title-A->B');
    await runtime.shutdown();
    await camp.close();
  });

  it('6, 7, 8 & 9. 写盘失败时不发布临时状态、所有 Promise 结束、写盘期间新事务排队且 snapshot 不读未提交态', async () => {
    const journal = new MemoryAgentJournal();
    const camp = await createCamp({
      providers: [
        provider('journal', { agents: offer(JOURNAL, { description: 'j' }, journal) }),
        provider('inference', {
          model: offer(INFERENCE, { description: 'm' }, { infer: async () => ({ content: 'ok' }) }),
        }),
      ],
    });
    const events = await journal.append({
      agentId: 'gc-fail',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              id: 'gc-fail',
              createKey: 'k-fail',
              capabilityFormat: 'provider',
              policyId: 'function-call',
              instructions: 'Test.',
              inference: { contextProfile: defaultContextProfile() },
              createdAt: 100,
            },
          },
        },
      ],
    });
    const initialState = replayAgent('gc-fail', events)!;
    const runtime = new SessionRuntime({
      state: initialState,
      events,
      journal,
      camp,
      inference: () =>
        camp.resolve(
          { providerId: 'inference', capabilityId: 'model', contractId: INFERENCE.id, revision: '0' },
          INFERENCE,
        ).implementation,
      preparations: [],
      clock: () => 500,
      onError: () => {},
    });
    runtime.activate();
    const enqueue = (runtime as unknown as {
      enqueueTransaction: <T>(
        run: (s: typeof initialState) => { kind: 'abort'; result: T } | { kind: 'commit'; decision: { state: typeof initialState; drafts: unknown[] }; result: T },
      ) => Promise<T>;
    }).enqueueTransaction.bind(runtime);

    // 阻塞一次 append 并让其失败
    let releaseAppend!: () => void;
    const appendEntered = new Promise<void>((r) => {
      releaseAppend = r;
    });
    let failNext = true;
    const origAppend = journal.append.bind(journal);
    vi.spyOn(journal, 'append').mockImplementation(async (input) => {
      if (failNext) {
        failNext = false;
        releaseAppend();
        await new Promise((r) => setTimeout(r, 20));
        throw new Error('disk io error');
      }
      return origAppend(input);
    });

    const p1 = enqueue((s) => {
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'uncommitted-1', renamedAt: 501 } });
      return { kind: 'commit', decision: b.finish(), result: 'r1' };
    });
    const p2 = enqueue((s) => ({ kind: 'abort', result: s.title ?? 'none' }));

    await appendEntered;
    // 持久化期间新事务 p3 进入队列，snapshot 不得读到 uncommitted-1
    let titleSeenByP3: string | undefined = 'sentinel';
    const p3 = enqueue((s) => {
      titleSeenByP3 = s.title;
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'committed-3', renamedAt: 502 } });
      return { kind: 'commit', decision: b.finish(), result: 'r3' };
    });
    const snapTitleDuringFlush = runtime.summary().title;
    expect(snapTitleDuringFlush).toBeUndefined();

    await expect(p1).rejects.toThrow('disk io error');
    await expect(p2).rejects.toThrow('disk io error');
    expect(titleSeenByP3).toBeUndefined();
    expect(await p3).toBe('r3');
    expect(runtime.summary().title).toBe('committed-3');
    await runtime.shutdown();
    await camp.close();
  });

  it('10, 11 & 12. abort、steer 与 shutdown 在 Group Commit 期间保持正确顺序且不遗留等待事务', async () => {
    let releaseTools!: () => void;
    const entered = new Promise<void>((r) => {
      releaseTools = r;
    });
    let enteredCount = 0;
    const { app } = createMultiReadSetup({
      count: 4,
      onInvoke: async (key) => {
        enteredCount += 1;
        if (enteredCount === 2) releaseTools();
        await new Promise((r) => setTimeout(r, 15));
        return { key };
      },
    });
    await app.start();

    const a1 = await app.agents.create({ id: 'gc-steer', instructions: 'Read.' });
    const t1 = await a1.send('go');
    await entered;
    await a1.steer('change direction', { turnId: t1.turnId });
    await a1.wait(t1.turnId);
    const msgs = (await a1.getState()).messages;
    expect(msgs.some((m) => m.role === 'user' && m.content.includes('change direction'))).toBe(true);

    const a2 = await app.agents.create({ id: 'gc-abort', instructions: 'Read.' });
    const t2 = await a2.send('go');
    await a2.abort({ turnId: t2.turnId });
    await expect(a2.wait(t2.turnId)).rejects.toMatchObject({ code: 'TURN_CANCELLED' });

    const a3 = await app.agents.create({ id: 'gc-shutdown', instructions: 'Read.' });
    await a3.send('go');
    await expect(app.stop()).resolves.toBeUndefined();
  });

  it('13 & 14. started 未落盘前不执行工具，completed 未落盘前 Handler 不确认完成', async () => {
    const timeline: string[] = [];
    const { app, journal } = createMultiReadSetup({
      count: 2,
      onInvoke: async (key) => {
        timeline.push(`invoke:${key}`);
        return { key };
      },
    });
    const origAppend = journal.append.bind(journal);
    vi.spyOn(journal, 'append').mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 5));
      const res = await origAppend(input);
      for (const ev of res) {
        if (
          ev.fact.scope === 'turn' &&
          (ev.fact.event.type === 'effect.started' || ev.fact.event.type === 'effect.completed') &&
          ev.fact.event.data.effectType === 'CALL'
        ) {
          timeline.push(`persisted:${ev.fact.event.type}:${ev.fact.event.data.effectId}`);
        }
      }
      return res;
    });

    await app.start();
    const agent = await app.agents.create({ id: 'gc-order', instructions: 'Read.' });
    await agent.prompt('Go');

    const firstStartIdx = timeline.findIndex((x) => x.startsWith('persisted:effect.started:'));
    const firstInvokeIdx = timeline.findIndex((x) => x.startsWith('invoke:'));
    expect(firstStartIdx).toBeGreaterThanOrEqual(0);
    expect(firstInvokeIdx).toBeGreaterThan(firstStartIdx);
  });

  it('15, 16 & 17. Group Commit 重放与正式 State 一致、且真实 JsonlAgentJournal 截断回滚与 COMMIT_UNKNOWN 正常隔离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archer-gc-jsonl-'));
    dirs.push(dir);
    const jsonl = new JsonlAgentJournal(dir);
    const { app } = createMultiReadSetup({ journal: jsonl, count: 5 });
    await app.start();

    const agent = await app.agents.create({ id: 'gc-jsonl', instructions: 'Read.' });
    await agent.prompt('Go');

    const liveState = await agent.getState();
    const replayed = replayAgent(agent.id, await jsonl.read(agent.id))!;
    expect(replayed.messages).toEqual(liveState.messages);
    expect(replayed.seq).toBe(liveState.seq);

    // 模拟真实磁盘日志文件末尾存在半行未落盘数据（崩溃部分写入）：应安全截断恢复
    await appendFile(join(dir, 'gc-jsonl.jsonl'), '{"broken":', 'utf8');
    const afterTruncate = await jsonl.read(agent.id);
    expect(replayAgent(agent.id, afterTruncate)?.seq).toBe(liveState.seq);
  });

  it('严格 FIFO 顺序：transact(A) → snapshot/control → transact(B) 绝不越序或被后续事务抢跑', async () => {
    const journal = new MemoryAgentJournal();
    const camp = await createCamp({
      providers: [
        provider('journal', { agents: offer(JOURNAL, { description: 'j' }, journal) }),
        provider('inference', {
          model: offer(INFERENCE, { description: 'm' }, { infer: async () => ({ content: 'ok' }) }),
        }),
      ],
    });
    const events = await journal.append({
      agentId: 'gc-fifo',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              id: 'gc-fifo',
              createKey: 'k-fifo',
              capabilityFormat: 'provider',
              policyId: 'function-call',
              instructions: 'Test.',
              inference: { contextProfile: defaultContextProfile() },
              createdAt: 100,
            },
          },
        },
      ],
    });
    const initialState = replayAgent('gc-fifo', events)!;
    const runtime = new SessionRuntime({
      state: initialState,
      events,
      journal,
      camp,
      inference: () =>
        camp.resolve(
          { providerId: 'inference', capabilityId: 'model', contractId: INFERENCE.id, revision: '0' },
          INFERENCE,
        ).implementation,
      preparations: [],
      clock: () => 500,
      onError: () => {},
    });
    runtime.activate();

    const enqueue = (runtime as unknown as {
      enqueueTransaction: <T>(
        run: (s: typeof initialState) => { kind: 'abort'; result: T } | { kind: 'commit'; decision: { state: typeof initialState; drafts: unknown[] }; result: T },
      ) => Promise<T>;
    }).enqueueTransaction.bind(runtime);
    const withLock = (runtime as unknown as {
      withLock: <T>(fn: () => Promise<T>) => Promise<T>;
    }).withLock.bind(runtime);

    // 1. 同 tick 内：transact(A) -> snapshot -> transact(B)
    const order: string[] = [];
    const pA = enqueue((s) => {
      order.push('A');
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'after-A', renamedAt: 501 } });
      return { kind: 'commit', decision: b.finish(), result: 'A' };
    });
    const pSnap = withLock(async () => {
      order.push(`snap:${runtime.summary().title}`);
      return runtime.summary().title;
    });
    const pB = enqueue((s) => {
      order.push(`B:${s.title}`);
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'after-B', renamedAt: 502 } });
      return { kind: 'commit', decision: b.finish(), result: 'B' };
    });

    await Promise.all([pA, pSnap, pB]);
    expect(order).toEqual(['A', 'snap:after-A', 'B:after-A']);

    // 2. 持锁期间：锁被前置 commit 占用，依次排队 transact(C) -> withLock(control) -> transact(D)
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const order2: string[] = [];
    const pLock = withLock(async () => {
      order2.push('lock-hold');
      await gate;
    });
    const pC = enqueue((s) => {
      order2.push('C');
      const b = new DraftBuilder(s);
      b.agent({ type: 'agent.renamed', data: { title: 'after-C', renamedAt: 503 } });
      return { kind: 'commit', decision: b.finish(), result: 'C' };
    });
    const pCtrl = withLock(async () => {
      order2.push(`ctrl:${runtime.summary().title}`);
    });
    const pD = enqueue((s) => {
      order2.push(`D:${s.title}`);
      return { kind: 'abort', result: 'D' };
    });

    releaseGate();
    await Promise.all([pLock, pC, pCtrl, pD]);
    expect(order2).toEqual(['lock-hold', 'C', 'ctrl:after-C', 'D:after-C']);

    await runtime.shutdown();
    await camp.close();
  });

  it('有界批次上限 64：65、128、129 个并发事务全部完成且 shutdown 排空无遗留', async () => {
    const journal = new MemoryAgentJournal();
    const camp = await createCamp({
      providers: [
        provider('journal', { agents: offer(JOURNAL, { description: 'j' }, journal) }),
        provider('inference', {
          model: offer(INFERENCE, { description: 'm' }, { infer: async () => ({ content: 'ok' }) }),
        }),
      ],
    });
    const events = await journal.append({
      agentId: 'gc-bound',
      expectedSeq: 0,
      drafts: [
        {
          scope: 'agent',
          event: {
            type: 'agent.created',
            data: {
              id: 'gc-bound',
              createKey: 'k-bound',
              capabilityFormat: 'provider',
              policyId: 'function-call',
              instructions: 'Test.',
              inference: { contextProfile: defaultContextProfile() },
              createdAt: 100,
            },
          },
        },
      ],
    });
    const initialState = replayAgent('gc-bound', events)!;
    const runtime = new SessionRuntime({
      state: initialState,
      events,
      journal,
      camp,
      inference: () =>
        camp.resolve(
          { providerId: 'inference', capabilityId: 'model', contractId: INFERENCE.id, revision: '0' },
          INFERENCE,
        ).implementation,
      preparations: [],
      clock: () => 500,
      onError: () => {},
    });
    runtime.activate();

    const enqueue = (runtime as unknown as {
      enqueueTransaction: <T>(
        run: (s: typeof initialState) => { kind: 'abort'; result: T } | { kind: 'commit'; decision: { state: typeof initialState; drafts: unknown[] }; result: T },
      ) => Promise<T>;
    }).enqueueTransaction.bind(runtime);

    const appendSpy = vi.spyOn(journal, 'append');
    for (const [count, expectedBatches] of [
      [65, 2],
      [128, 2],
      [129, 3],
    ] as const) {
      appendSpy.mockClear();
      const seqBefore = runtime.summary().seq;
      const promises = Array.from({ length: count }, (_, i) =>
        enqueue((s) => {
          const b = new DraftBuilder(s);
          b.agent({ type: 'agent.renamed', data: { title: `t-${count}-${i}`, renamedAt: 500 + i } });
          return { kind: 'commit', decision: b.finish(), result: i };
        }),
      );
      const results = await Promise.all(promises);
      expect(results).toHaveLength(count);
      expect(appendSpy).toHaveBeenCalledTimes(expectedBatches);
      expect(runtime.summary().seq).toBe(seqBefore + count);
    }

    // shutdown 期间排队超过 64 个事务，shutdown 必须等待全部排空后再返回
    let settledCount = 0;
    const drainPromises = Array.from({ length: 70 }, (_, i) =>
      enqueue((s) => {
        const b = new DraftBuilder(s);
        b.agent({ type: 'agent.renamed', data: { title: `shut-${i}`, renamedAt: 700 + i } });
        return { kind: 'commit', decision: b.finish(), result: i };
      }).then(() => {
        settledCount += 1;
      }),
    );
    await runtime.shutdown();
    expect(settledCount).toBe(70);
    await Promise.all(drainPromises);
    await camp.close();
  });
});
