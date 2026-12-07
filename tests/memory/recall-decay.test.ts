/** 第一阶段记忆选择与自然遗忘行为测试：Score = Relevance × Strength × Retention。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamp, INFERENCE_PREPARE, TOOL } from '@archer/camp';
import type { MemoryRecallResult } from '@archer/contracts';
import {
  computeMemoryStrength,
  memoryProvider,
  retentionWeight,
  workspaceMemoryProvider,
} from '@archer/memory';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempDir() {
  const root = await mkdtemp(join(tmpdir(), 'archer-memory-decay-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('确定性回忆选择与自然遗忘', () => {
  it('1. 相同相关性下，新近 episodic 记忆排在陈旧 episodic 记忆之前', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'decay-order' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    await remember.invoke(
      {
        id: 'ep-old',
        kind: 'episodic',
        content: 'Investigated deployment timeout on staging gateway.',
        tags: ['deployment'],
      },
      { signal: camp.signal },
    );
    now = BASE_TIME + 60 * DAY_MS;
    await remember.invoke(
      {
        id: 'ep-new',
        kind: 'episodic',
        content: 'Investigated deployment timeout on staging gateway.',
        tags: ['deployment'],
      },
      { signal: camp.signal },
    );

    const result = (await recall.invoke(
      { query: 'deployment timeout gateway' },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    expect(result.matches.map((m) => m.id)).toEqual(['ep-new', 'ep-old']);
    expect(result.matches[0]!.score).toBeGreaterThan(result.matches[1]!.score);
    expect(result.matches[1]!.score).toBeGreaterThan(0);
  });

  it('2. 高相关性的陈旧 episodic 记忆不会被永久淘汰，仍能压过低相关性的新记忆', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'high-rel-old' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    await remember.invoke(
      {
        id: 'ep-old-exact',
        kind: 'episodic',
        content: 'PostgreSQL connection pool exhaustion fix using pgbouncer transaction pooling mode.',
        tags: ['postgresql', 'pgbouncer'],
      },
      { signal: camp.signal },
    );

    now = BASE_TIME + 365 * DAY_MS;
    await remember.invoke(
      {
        id: 'ep-new-weak',
        kind: 'episodic',
        content: 'Updated weekly meeting notes and lunch schedule; mentioned postgresql briefly.',
        tags: ['notes'],
      },
      { signal: camp.signal },
    );

    const result = (await recall.invoke(
      { query: 'postgresql pgbouncer transaction pooling exhaustion' },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    expect(result.matches.map((m) => m.id)).toEqual(['ep-old-exact', 'ep-new-weak']);
    expect(result.matches[0]!.score).toBeGreaterThan(result.matches[1]!.score);
  });

  it('3. pinned 记忆不参与自然衰减（即便为陈旧 episodic）', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'pinned-nodecay' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    const oldPinned = await remember.invoke(
      {
        id: 'ep-pinned-old',
        kind: 'episodic',
        pinned: true,
        content: 'Production incident postmortem rule for database failover.',
      },
      { signal: camp.signal },
    );
    now = BASE_TIME + 180 * DAY_MS;
    await remember.invoke(
      {
        id: 'ep-unpinned-old',
        kind: 'episodic',
        pinned: false,
        content: 'Production incident postmortem rule for database failover.',
      },
      { signal: camp.signal },
    );

    // 将 unpinned 设成与 pinned 一样的 180 天年龄对比：直接构造同龄 unpinned 与 pinned 比较强度
    expect(computeMemoryStrength((oldPinned as { trace: Parameters<typeof computeMemoryStrength>[0] }).trace, now)).toBe(1);

    const result = (await recall.invoke(
      { query: 'production incident postmortem database failover' },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    // 180 天前的 pinned 与刚创建的 unpinned 同相关性，两者强度均为 1，分数应相等
    expect(result.matches).toHaveLength(2);
    expect(result.matches[0]!.score).toBeCloseTo(result.matches[1]!.score, 10);
  });

  it('4. invalidated 记忆不参与默认召回与 context 自动准备', async () => {
    const dir = await tempDir();
    const now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'invalidated' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const forget = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'forget')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;
    const context = camp.resolve(camp.list(INFERENCE_PREPARE)[0]!.ref, INFERENCE_PREPARE).implementation;

    await remember.invoke(
      { id: 'inv-1', kind: 'episodic', content: 'Deprecated staging endpoint is https://old.example.com' },
      { signal: camp.signal },
    );
    await forget.invoke(
      { operationId: 'op-inv-1', id: 'inv-1', expectedVersion: 1, mode: 'invalidate', reason: 'outdated' },
      { signal: camp.signal },
    );

    const recalled = (await recall.invoke(
      { query: 'staging endpoint' },
      { signal: camp.signal },
    )) as MemoryRecallResult;
    expect(recalled.matches).toHaveLength(0);

    const prepared = (await context.prepare(
      { query: 'staging endpoint' },
      { signal: camp.signal },
    )) as MemoryRecallResult;
    expect(prepared.matches).toHaveLength(0);
  });

  it('5. faded 记忆仅在 Retention 乘数降权一次，不重复降权', async () => {
    const dir = await tempDir();
    const now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'faded-once' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const forget = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'forget')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    const activeRes = (await remember.invoke(
      { id: 'sem-active', kind: 'semantic', content: 'TypeScript strict null checks guideline.' },
      { signal: camp.signal },
    )) as { trace: Parameters<typeof retentionWeight>[0] };
    const fadedRes = (await remember.invoke(
      { id: 'sem-faded', kind: 'semantic', content: 'TypeScript strict null checks guideline.' },
      { signal: camp.signal },
    )) as { trace: Parameters<typeof retentionWeight>[0] };

    const afterFade = (await forget.invoke(
      { operationId: 'op-fade-1', id: 'sem-faded', expectedVersion: 1, mode: 'fade' },
      { signal: camp.signal },
    )) as { trace: Parameters<typeof retentionWeight>[0] };

    expect(retentionWeight(activeRes.trace)).toBe(1);
    expect(retentionWeight(afterFade.trace)).toBe(0.5);
    expect(fadedRes.trace.retention).toBe('active');

    const result = (await recall.invoke(
      { query: 'TypeScript strict null checks', includeFaded: true },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    expect(result.matches.map((m) => m.id)).toEqual(['sem-active', 'sem-faded']);
    // faded 仅乘一次 0.5（非 0.25）
    expect(result.matches[1]!.score).toBeCloseTo(result.matches[0]!.score * 0.5, 10);
  });

  it('6. 长期知识（semantic / procedural）不随时间衰减而错误淘汰', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'long-term' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    await remember.invoke(
      { id: 'sem-old', kind: 'semantic', content: 'Use pnpm test to run workspace vitest suite.' },
      { signal: camp.signal },
    );
    await remember.invoke(
      { id: 'proc-old', kind: 'procedural', content: 'Use pnpm test to run workspace vitest suite.' },
      { signal: camp.signal },
    );

    now = BASE_TIME + 365 * DAY_MS;
    await remember.invoke(
      { id: 'ep-new', kind: 'episodic', content: 'Use pnpm test to run workspace vitest suite.' },
      { signal: camp.signal },
    );

    const result = (await recall.invoke(
      { query: 'pnpm test vitest suite' },
      { signal: camp.signal },
    )) as MemoryRecallResult;

    expect(result.matches).toHaveLength(3);
    // 365 天前的 semantic/procedural 与刚创建的 episodic 强度均为 1，分数相同
    expect(result.matches[0]!.score).toBeCloseTo(result.matches[1]!.score, 10);
    expect(result.matches[1]!.score).toBeCloseTo(result.matches[2]!.score, 10);
  });

  it('7. personal / project 作用域严格隔离，且支持中英文 BM25 分词排序', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [
        workspaceMemoryProvider({ directory: dir, namespace: 'scoped-bm25' }, 'memory', {
          now: () => now,
        }),
      ],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;

    const wsA = { cwd: join(dir, 'repo-a'), access: 'read' as const };
    const wsB = { cwd: join(dir, 'repo-b'), access: 'read' as const };

    await remember.invoke(
      {
        scope: 'personal',
        id: 'p-1',
        kind: 'episodic',
        content: '个人偏好：使用中文回复并在 Archer 项目中保持简洁。',
      },
      { signal: camp.signal },
    );
    await remember.invoke(
      {
        scope: 'project',
        id: 'a-old',
        kind: 'episodic',
        content: '排查 Archer 记忆检索与中文分词排序问题。',
      },
      { signal: camp.signal, workspace: wsA },
    );
    now = BASE_TIME + 45 * DAY_MS;
    await remember.invoke(
      {
        scope: 'project',
        id: 'a-new',
        kind: 'episodic',
        content: '排查 Archer 记忆检索与中文分词排序问题。',
      },
      { signal: camp.signal, workspace: wsA },
    );
    await remember.invoke(
      {
        scope: 'project',
        id: 'b-1',
        kind: 'semantic',
        content: 'Repo B 独立记忆：Archer 中文分词。',
      },
      { signal: camp.signal, workspace: wsB },
    );

    const personalRes = (await recall.invoke(
      { scope: 'personal', query: 'Archer 中文' },
      { signal: camp.signal, workspace: wsA },
    )) as MemoryRecallResult;
    expect(personalRes.matches.map((m) => m.id)).toEqual(['p-1']);

    const projectARes = (await recall.invoke(
      { scope: 'project', query: 'archer 中文分词' },
      { signal: camp.signal, workspace: wsA },
    )) as MemoryRecallResult;
    expect(projectARes.matches.map((m) => m.id)).toEqual(['a-new', 'a-old']);

    const projectBRes = (await recall.invoke(
      { scope: 'project', query: 'Archer 中文分词' },
      { signal: camp.signal, workspace: wsB },
    )) as MemoryRecallResult;
    expect(projectBRes.matches.map((m) => m.id)).toEqual(['b-1']);
  });

  it('8. 普通召回更新 recallHistory 时不改变 updatedAt，也不重置自然衰减', async () => {
    const dir = await tempDir();
    let now = BASE_TIME;
    const camp = await createCamp({
      providers: [memoryProvider({ directory: dir, namespace: 'recall-no-reset' }, 'memory', { now: () => now })],
    });
    cleanups.push(() => camp.close());

    const remember = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'remember')!.ref,
      TOOL,
    ).implementation;
    const recall = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'recall')!.ref,
      TOOL,
    ).implementation;
    const get = camp.resolve(
      camp.list(TOOL).find((item) => item.ref.capabilityId === 'get')!.ref,
      TOOL,
    ).implementation;

    await remember.invoke(
      {
        id: 'ep-decay-check',
        kind: 'episodic',
        content: 'Observed cache invalidation race condition during deploy.',
      },
      { signal: camp.signal },
    );

    now = BASE_TIME + 30 * DAY_MS;
    const beforeRecall = (await get.invoke({ id: 'ep-decay-check' }, { signal: camp.signal })) as {
      trace: Parameters<typeof computeMemoryStrength>[0];
    };
    const strengthBefore = computeMemoryStrength(beforeRecall.trace, now);
    expect(strengthBefore).toBeCloseTo(0.6, 6);

    // 多次召回更新 recallHistory.count 与 lastRecalledAt
    await recall.invoke({ query: 'cache invalidation race' }, { signal: camp.signal });
    now = BASE_TIME + 35 * DAY_MS;
    await recall.invoke({ query: 'cache invalidation race' }, { signal: camp.signal });

    const afterRecall = (await get.invoke({ id: 'ep-decay-check' }, { signal: camp.signal })) as {
      trace: Parameters<typeof computeMemoryStrength>[0];
    };
    expect(afterRecall.trace.recallHistory.count).toBe(2);
    expect(afterRecall.trace.recallHistory.lastRecalledAt).toBe(BASE_TIME + 35 * DAY_MS);
    expect(afterRecall.trace.updatedAt).toBe(BASE_TIME);
    expect(computeMemoryStrength(afterRecall.trace, now)).toBeLessThan(strengthBefore);
  });
});
