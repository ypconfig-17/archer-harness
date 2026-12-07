/** 持久化记忆 Provider：MemoryTrace 领域契约、事件日志恢复、BM25 回忆与上下文预算边界。 */
import { appendFile, mkdtemp, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createArcherContextBuilder } from '@archer/runtime';
import { freezeSnapshot, type JsonObject } from '@archer/contracts';
import { memoryProvider } from '@archer/memory';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'archer-memory-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function memory(dir: string, namespace = 'project:archer') {
  const context = createArcherContextBuilder().build();
  const resource = memoryProvider({ directory: dir, namespace });
  await resource.open?.({ signal: context.signal });
  cleanups.push(async () => {
    await resource.close?.();
    await context.dispose();
  });
  return {
    resource,
    call: async (name: string, input: JsonObject, signal = context.signal): Promise<any> => {
      const cap = resource.capabilities[name];
      if (!cap) throw new Error(`Missing capability ${name}`);
      if ('prepare' in cap.implementation) return cap.implementation.prepare(input, { signal });
      return cap.implementation.invoke(input, { signal });
    },
  };
}

describe('持久化记忆 Provider', () => {
  it('历史日志中的退役元数据可加载，且不进入领域投影或新写入', async () => {
    const root = await directory();
    const first = await memory(root);
    await first.call('remember', { id: 'seed', content: 'Committed fact.' });
    await first.resource.close?.();
    const file = join(root, (await readdir(root))[0]!);
    const seed = JSON.parse((await readFile(file, 'utf8')).trim());
    // 构造已提交的追加事实，不通过新写入入口产生训练标记。
    await appendFile(
      file,
      JSON.stringify({
        ...seed,
        seq: 2,
        id: 'recorded',
        cognitionToken: 'recorded-sample',
      }) + '\n',
    );
    const before = await readFile(file, 'utf8');
    const reopened = await memory(root);
    const restored = (await reopened.call('get', { id: 'recorded' })).trace;
    expect(restored.content).toBe('Committed fact.');
    expect(restored).not.toHaveProperty('cognitionToken');
    expect(await readFile(file, 'utf8')).toBe(before);
    await expect(
      reopened.call('remember', {
        id: 'injected',
        content: 'New fact.',
        cognitionToken: 'new-sample',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const saved = await reopened.call('remember', { id: 'fresh', content: 'New fact.' });
    expect(saved.trace).not.toHaveProperty('cognitionToken');
  });

  it('工厂只构造对象，配置必须明确目录和命名空间', async () => {
    const root = await directory();
    const target = join(root, 'nested', 'memory');
    const invalid: JsonObject[] = [
      { directory: 'relative', namespace: 'x' },
      { directory: target, namespace: '' },
      { directory: target, namespace: 'x', extra: true },
    ];
    for (const config of invalid) {
      expect(() => memoryProvider(config)).toThrow();
    }
    const resource = memoryProvider({ directory: target, namespace: 'project' });
    const context = createArcherContextBuilder().build();
    cleanups.push(() => context.dispose());
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await resource.open?.({ signal: context.signal });
    await resource.close?.();
    expect((await stat(target)).isDirectory()).toBe(true);
  });

  it('能力声明可发现，主动记住和回忆使用 Tool.invoke，关闭后不能访问数据', async () => {
    const m = await memory(await directory());
    expect(Object.keys(m.resource.capabilities)).toEqual([
      'remember',
      'revise',
      'forget',
      'get',
      'recall',
      'context',
    ]);
    const first = await m.call('remember', {
      id: 'preference.language',
      kind: 'semantic',
      content: '用户希望中文回答。',
      tags: [' preference ', 'language', 'language'],
      origins: [{ type: 'user', label: 'user-request' }],
    });
    expect(first).toMatchObject({
      namespace: 'project:archer',
      created: true,
      trace: {
        seq: 1,
        id: 'preference.language',
        version: 1,
        kind: 'semantic',
        tags: ['language', 'preference'],
        origins: [{ type: 'user', label: 'user-request' }],
        validity: 'valid',
        retention: 'active',
        recallHistory: { count: 0 },
      },
    });
    expect(first.trace.createdAt).toBeGreaterThan(0);
    expect(await m.call('get', { id: 'preference.language' })).toEqual({
      namespace: 'project:archer',
      trace: first.trace,
    });
    expect(await m.call('get', { id: 'missing' })).toEqual({
      namespace: 'project:archer',
      trace: null,
    });
    const result = await m.call('recall', { query: '请用中文回答' });
    expect(result.matches[0].id).toBe('preference.language');
    expect(result.matches[0].recallHistory.count).toBe(0);
    // recall 命中后更新内存投影的 recallHistory，但不写盘。
    const afterRecall = await m.call('get', { id: 'preference.language' });
    expect(afterRecall.trace.recallHistory.count).toBe(1);
    expect(Object.isFrozen(result.matches)).toBe(true);
    await m.resource.close?.();
    await expect(m.call('recall', {})).rejects.toThrow('not open');
    await expect(m.call('context', { query: '' })).rejects.toThrow('not open');
  });

  it('同 id 同规范化输入幂等，不同内容或来源冲突，不覆盖旧记忆', async () => {
    const root = await directory();
    const m = await memory(root);
    const first = await m.call('remember', {
      id: 'same',
      content: 'A durable fact.',
      tags: ['b', 'a'],
    });
    expect(
      await m.call('remember', {
        id: 'same',
        content: 'A durable fact.',
        tags: [' a ', 'b', 'a'],
      }),
    ).toEqual({ ...first, created: false });
    await expect(m.call('remember', { id: 'same', content: 'Different.' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      m.call('remember', {
        id: 'same',
        content: 'A durable fact.',
        tags: ['a', 'b'],
        origins: [{ type: 'user', label: 'different' }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const file = join(root, (await readdir(root))[0]);
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(1);
    expect((await m.call('get', { id: 'same' })).trace.content).toBe('A durable fact.');
  });

  it('多个实例与符号链接别名共享写入边界，重复 ID 不会并发插入', async () => {
    const root = await directory();
    const data = join(root, 'data');
    const first = await memory(data);
    await symlink(data, join(root, 'alias'));
    const second = await memory(join(root, 'alias'));
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).call('remember', { id: 'same', content: 'Once.' }),
      ),
    );
    expect(results.filter((result) => result.created)).toHaveLength(1);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).call('remember', {
          id: `id-${index}`,
          content: `Entry ${index}`,
        }),
      ),
    );
    const raw = await readFile(join(data, (await readdir(data))[0]), 'utf8');
    expect(
      raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).seq),
    ).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
  });

  it('冷重开保留内容，命名空间不共享条目，也不能构造宿主路径', async () => {
    const root = await directory();
    const first = await memory(root, '../project-a');
    await first.call('remember', { id: 'entry', content: 'Project A.' });
    await first.resource.close?.();
    const restored = await memory(root, '../project-a');
    const other = await memory(root, 'project-b');
    expect((await restored.call('get', { id: 'entry' })).trace.content).toBe('Project A.');
    expect((await other.call('get', { id: 'entry' })).trace).toBe(null);
    expect((await readdir(root)).every((name) => /^[a-f0-9]{64}\.jsonl$/.test(name))).toBe(true);
  });

  it('只忽略未完成残尾，下一次写入修复残尾并保留全部已发布条目', async () => {
    const root = await directory();
    const first = await memory(root);
    await first.call('remember', { id: 'one', content: 'One.' });
    await first.resource.close?.();
    const file = join(root, (await readdir(root))[0]);
    await appendFile(file, '{"seq":2,"type":"remember","id":"unfinished"');
    const restored = await memory(root);
    expect((await restored.call('get', { id: 'unfinished' })).trace).toBe(null);
    const second = await restored.call('remember', { id: 'two', content: 'Two.' });
    expect(second.trace.seq).toBe(2);
    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines.map((entry) => entry.id)).toEqual(['one', 'two']);
  });

  it('完整损坏行明确拒绝打开，不自动吞掉坏数据', async () => {
    const root = await directory();
    const first = await memory(root);
    await first.resource.close?.();
    const file = join(root, (await readdir(root))[0]);
    await appendFile(file, '{bad JSON}\n');
    await expect(memory(root)).rejects.toMatchObject({ code: 'EVENT_LOG_CORRUPT' });
    expect(await readFile(file, 'utf8')).toBe('{bad JSON}\n');
  });

  it('回忆支持英文大小写、中文双字词、标签和稳定的近期排序', async () => {
    const m = await memory(await directory());
    await m.call('remember', { id: 'one', content: 'Prefer TypeScript for projects.' });
    await m.call('remember', {
      id: 'two',
      content: 'Use Chinese responses.',
      tags: ['TypeScript'],
    });
    expect(
      (await m.call('recall', { query: 'TYPESCRIPT' })).matches.map((match: any) => match.id),
    ).toEqual(['two', 'one']);
    expect((await m.call('recall', {})).matches.map((match: any) => match.id)).toEqual([
      'two',
      'one',
    ]);
    expect((await m.call('recall', { query: 'nonexistent' })).matches).toEqual([]);
    expect((await m.call('recall', { query: '!!!' })).matches).toEqual([]);
    const limited = await m.call('recall', { limit: 1 });
    expect(limited).toMatchObject({ total: 2, truncated: true });
  });

  it('长内容返回显式截断的命中片段，完整内容仍可按 id 读取', async () => {
    const m = await memory(await directory());
    const content = 'a'.repeat(700) + ' relevant keyword ' + 'b'.repeat(700);
    await m.call('remember', { id: 'long', content });
    const result = await m.call('recall', { query: 'keyword' });
    expect(result.truncated).toBe(true);
    expect(result.matches[0].excerpt).toContain('keyword');
    expect(result.matches[0].excerpt.length).toBeLessThan(520);
    expect((await m.call('get', { id: 'long' })).trace.content).toBe(content);
  });

  it('context 需要显式查询或推理快照，空查询不自动注入近期记忆', async () => {
    const m = await memory(await directory());
    await m.call('remember', { id: 'fact', content: '中文回答。' });
    await expect(m.call('context', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await m.call('context', { query: '' })).matches).toEqual([]);
    expect((await m.call('context', { query: '中文回答' })).matches[0].id).toBe('fact');
  });

  it('context 从不可变快照中选择最新 user 消息，不读取工具文本或修改历史', async () => {
    const root = await directory();
    const m = await memory(root);
    await m.call('remember', { id: 'language', content: '用户希望中文回答。' });
    const signal = new AbortController().signal;
    const inference = freezeSnapshot({
      messages: [
        { role: 'system' as const, content: 'Original system instructions.' },
        { role: 'user' as const, content: 'Unrelated old query.' },
        { role: 'assistant' as const, content: 'Previous response.' },
        { role: 'user' as const, content: '请用中文回答' },
        { role: 'tool' as const, content: 'Unrelated tool output.' },
      ],
    });
    const context = { signal, inference };
    const result = (await m.resource.capabilities.context!.implementation.prepare(
      {},
      context,
    )) as any;
    expect(result.query).toBe('请用中文回答');
    expect(result.matches[0].id).toBe('language');
    expect(inference.messages[0].content).toBe('Original system instructions.');
    expect(inference.messages).toHaveLength(5);
    expect(
      (await readFile(join(root, (await readdir(root))[0]), 'utf8')).trim().split('\n'),
    ).toHaveLength(1);
  });

  it('context 为 Runtime 预留大小预算，缩减条目时明确标记截断', async () => {
    const m = await memory(await directory());
    for (let index = 0; index < 10; index++)
      await m.call('remember', {
        id: `entry-${index}`,
        content: '记忆'.repeat(256),
        tags: Array.from({ length: 16 }, (_, tag) => '标'.repeat(60) + tag),
        origins: [{ type: 'import', label: '来'.repeat(256) }],
      });
    const result = await m.call('context', { query: '记忆', limit: 10 });
    expect(result.total).toBe(10);
    expect(result.truncated).toBe(true);
    expect(result.matches.length).toBeLessThan(10);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(49_152);
  });

  it('输入限制与写入前取消不产生条目，资源 close 幂等', async () => {
    const m = await memory(await directory());
    const invalid: JsonObject[] = [
      { id: '../bad', content: 'text' },
      { id: 'blank', content: '  ' },
      { id: 'big', content: '中'.repeat(8192) },
      { id: 'tag', content: 'text', tags: [' '] },
    ];
    for (const input of invalid) {
      await expect(m.call('remember', input)).rejects.toThrow();
    }
    const controller = new AbortController();
    controller.abort();
    await expect(
      m.call('remember', { id: 'cancelled', content: 'No.' }, controller.signal),
    ).rejects.toThrow();
    expect((await m.call('recall', {})).matches).toEqual([]);
    const closing = m.resource.close!();
    expect(m.resource.close!()).toBe(closing);
    await closing;
    await expect(m.resource.open!({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('支持 key 唯一性、CAS 修订、OperationReceipt 前置幂等、失效/淡化遗忘与冷重开恢复', async () => {
    const root = await directory();
    const m = await memory(root);
    const created = await m.call('remember', {
      id: 'auth-decision',
      kind: 'semantic',
      key: 'auth.strategy',
      context: 'Archer 鉴权模块',
      content: '采用 JWT 无状态认证。',
      tags: ['auth', 'security'],
      pinned: true,
    });
    expect(created).toMatchObject({
      created: true,
      trace: {
        id: 'auth-decision',
        version: 1,
        kind: 'semantic',
        key: 'auth.strategy',
        context: 'Archer 鉴权模块',
        pinned: true,
        validity: 'valid',
        retention: 'active',
      },
    });

    // 同作用域内同一个 key 不允许存在第二条 valid 记忆。
    await expect(
      m.call('remember', {
        id: 'auth-decision-dup',
        kind: 'semantic',
        key: 'auth.strategy',
        content: '采用 Session Cookie。',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // 基于 expectedVersion=1 修订为 v2。
    const revised = await m.call('revise', {
      operationId: 'op-rev-1',
      id: 'auth-decision',
      expectedVersion: 1,
      content: '采用 Session Cookie 认证。',
      tags: ['auth', 'cookie'],
    });
    expect(revised).toMatchObject({
      applied: true,
      trace: {
        id: 'auth-decision',
        version: 2,
        content: '采用 Session Cookie 认证。',
        validity: 'valid',
      },
    });

    // 即使后续版本已推进到 v3，使用原 operationId 重试 op-rev-1 仍应命中前置幂等返回 v2 快照，不误报 CONFLICT。
    await m.call('revise', {
      operationId: 'op-rev-2',
      id: 'auth-decision',
      expectedVersion: 2,
      content: '最终采用 HttpOnly Session Cookie。',
    });
    const retryV1 = await m.call('revise', {
      operationId: 'op-rev-1',
      id: 'auth-decision',
      expectedVersion: 1,
      content: '采用 Session Cookie 认证。',
      tags: ['auth', 'cookie'],
    });
    expect(retryV1).toMatchObject({
      applied: false,
      trace: { version: 2, content: '采用 Session Cookie 认证。' },
    });

    // 同一 operationId 用于不同载荷必须拒绝。
    await expect(
      m.call('revise', {
        operationId: 'op-rev-1',
        id: 'auth-decision',
        expectedVersion: 1,
        content: '篡改载荷',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // 先测试 fade 淡化：保留 validity='valid'，不进入 context 主动召回，但显式 recall 仍可查到且权重降低。
    const faded = await m.call('forget', {
      operationId: 'op-fade-1',
      id: 'auth-decision',
      expectedVersion: 3,
      mode: 'fade',
    });
    expect(faded).toMatchObject({
      applied: true,
      trace: { version: 4, validity: 'valid', retention: 'faded' },
    });
    expect((await m.call('context', { query: 'Cookie' })).matches).toEqual([]);
    expect((await m.call('recall', { query: 'Cookie' })).matches).toHaveLength(1);

    // invalidate 失效后从默认搜索排除并释放 key。
    const forgotten = await m.call('forget', {
      operationId: 'op-inv-1',
      id: 'auth-decision',
      expectedVersion: 4,
      mode: 'invalidate',
      reason: '已切换方案',
    });
    expect(forgotten).toMatchObject({
      applied: true,
      trace: { version: 5, validity: 'invalidated', invalidatedReason: '已切换方案' },
    });
    expect((await m.call('recall', { query: 'Cookie' })).matches).toEqual([]);
    expect(
      (await m.call('recall', { query: 'Cookie', includeInvalidated: true })).matches,
    ).toHaveLength(1);

    // 释放 key 后允许新记忆绑定该 key，且冷重开后完整恢复投影。
    await m.call('remember', {
      id: 'auth-v2',
      kind: 'semantic',
      key: 'auth.strategy',
      content: '使用 OAuth 2.1。',
    });
    await m.resource.close!();

    const reopened = await memory(root);
    expect(await reopened.call('get', { id: 'auth-decision' })).toMatchObject({
      trace: { version: 5, validity: 'invalidated' },
    });
    expect(await reopened.call('get', { id: 'auth-v2' })).toMatchObject({
      trace: { version: 1, key: 'auth.strategy', validity: 'valid' },
    });
  });

  it('context 准备受独立总预算与 pinned 30% 配额约束，且支持 kind/tags 过滤', async () => {
    const m = await memory(await directory());
    // maxChars = 1000 时，pinned 配额为 300 字符；每条 200 字符，最多只能纳入 1 条 pinned。
    await m.call('remember', {
      id: 'pin-1',
      kind: 'semantic',
      content: 'P'.repeat(200),
      pinned: true,
    });
    await m.call('remember', {
      id: 'pin-2',
      kind: 'semantic',
      content: 'Q'.repeat(200),
      pinned: true,
    });
    await m.call('remember', {
      id: 'normal-1',
      kind: 'procedural',
      content: '使用串行队列解决 SQLite 写入锁冲突。',
      tags: ['sqlite', 'concurrency'],
    });
    const ctx = await m.call('context', { query: 'SQLite 写入锁', limit: 10, maxChars: 1000 });
    const pinnedCount = (ctx.matches as Array<{ pinned: boolean }>).filter(
      (item) => item.pinned,
    ).length;
    expect(pinnedCount).toBe(1);
    expect(ctx.truncated).toBe(true);
    expect((ctx.matches as Array<{ id: string }>).some((item) => item.id === 'normal-1')).toBe(
      true,
    );

    const filtered = await m.call('recall', {
      query: 'SQLite',
      kind: 'procedural',
      tags: ['sqlite'],
    });
    expect(filtered.total).toBe(1);
    expect((await m.call('recall', { query: 'SQLite', kind: 'episodic' })).total).toBe(0);
  });
});
