/** 只读工具批次受控并发：聚合连续 read 调用、保持结果顺序、写操作截断与授权隔离。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Archer, CallBatchEffect, Effect, Inference } from '@archer/contracts';
import { createArcher } from '@archer/runtime';
import { withAuthorization, type HandlerContext } from '@archer/handler';
import { createCamp, INFERENCE, JOURNAL, offer, provider, tool } from '@archer/camp';
import { MemoryAgentJournal } from '@archer/storage';
import { testCamp } from '../helpers/application';
import { toolReply } from '../helpers/inference';

const running: Archer[] = [];
afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

it.each([
  { before: 'shell', after: 'read', expected: 'PERMISSION_DENIED' },
  { before: 'read', after: undefined, expected: 'ORIGINAL' },
] as const)('刷新 $before → $after 后仍按旧引用准入和执行', async ({ before, after, expected }) => {
  const captured = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let refreshed = false;
  const invoke = vi.fn(() => 'ORIGINAL');
  const camp = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal.' }, new MemoryAgentJournal()),
      }),
      provider('inference', {
        model: offer(
          INFERENCE,
          { description: 'Inference.' },
          {
            async infer(effect) {
              if (effect.messages.some((message) => message.role === 'tool'))
                return { content: 'Done.' };
              captured.resolve();
              await resume.promise;
              return {
                content: '',
                stopReason: 'toolUse',
                toolCalls: [{ id: 'call', name: effect.tools![0]!.name, input: {} }],
              };
            },
          },
        ),
      }),
      {
        id: 'refreshable',
        create() {
          const execution = refreshed ? after : before;
          return provider(
            'refreshable',
            execution
              ? {
                  action: tool({
                    description: 'Test action.',
                    execution,
                    inputSchema: { type: 'object' },
                    invoke: refreshed ? () => 'REPLACEMENT' : invoke,
                  }),
                }
              : {},
          );
        },
      },
    ],
  });
  const archer = createArcher({ camp });
  try {
    await archer.start();
    const agent = await archer.agents.create({ id: 'refresh', instructions: 'Act.' });
    const turn = await agent.send('Run the action.');
    await captured.promise;
    refreshed = true;
    await camp.refreshProvider('refreshable');
    resume.resolve();
    await agent.wait(turn.turnId);
    const message = (await agent.getState()).messages.find((item) => item.role === 'tool');
    expect(message?.content).toContain(expected);
    expect(invoke).toHaveBeenCalledTimes(before === 'read' ? 1 : 0);
  } finally {
    resume.resolve();
    await archer.stop();
    await camp.close();
  }
});

describe('只读工具批次并发', () => {
  it('同一模型回复中的阶段声明和计划修订各自提交，再批量执行独立读取', async () => {
    const journal = new MemoryAgentJournal();
    const steps = [{ text: '核对项目', status: 'in_progress' }];
    const app = createArcher({
      camp: testCamp({
        journal,
        providers: [
          provider('lookup', {
            read: tool({
              description: 'Read an item.',
              inputSchema: { type: 'object' },
              execution: 'read',
              invoke: () => 'source',
            }),
          }),
        ],
        inference: {
          infer: async (effect) => {
            if (effect.messages.some((message) => message.role === 'tool')) {
              return { content: 'Done.' };
            }
            const calls = [
              toolReply(effect, 'files.activity_update', { name: '核对', status: '开始核对' }),
              toolReply(effect, 'files.activity_update', { name: '核对', status: '读取资料' }),
              toolReply(effect, 'files.plan', {
                action: 'create',
                planId: 'work',
                title: '核对项目',
                expectedRevision: null,
                steps,
              }),
              toolReply(effect, 'files.plan', {
                action: 'update',
                planId: 'work',
                title: '核对项目',
                expectedRevision: 1,
                steps,
              }),
              toolReply(effect, 'lookup.read'),
              toolReply(effect, 'lookup.read'),
            ];
            return {
              content: '',
              stopReason: 'toolUse',
              toolCalls: calls.map((reply, index) => ({
                ...reply.toolCalls![0]!,
                id: `call-${index}`,
              })),
            };
          },
        },
      }),
    });
    running.push(app);
    await app.start();
    const agent = await app.agents.create({ id: 'activity-batch', instructions: 'Work.' });
    await agent.prompt('核对项目');

    const events = (await journal.read(agent.id)).flatMap(({ fact }) =>
      fact.scope === 'turn' ? [fact.event] : [],
    );
    expect(
      events.filter((event) => event.type === 'effect.created').map(({ data }) => data.effect.type),
    ).toEqual(['INFER', 'CALL', 'CALL', 'CALL', 'CALL', 'CALL_BATCH', 'INFER']);
    const declarations = events.flatMap((event) =>
      event.type === 'effect.completed' && event.data.effectType === 'CALL'
        ? [event.data.result.value]
        : [],
    );
    expect(declarations).toMatchObject([
      { metadata: { activity: { activityId: 'act-1', revision: 1 } } },
      { metadata: { activity: { activityId: 'act-1', revision: 2 } } },
      { metadata: { plan: { planId: 'work', revision: 1 } } },
      { metadata: { plan: { planId: 'work', revision: 2 } } },
    ]);
  });

  it('连续只读调用并发执行为单个 CALL_BATCH，并按原 toolCallId 顺序折叠结果', async () => {
    const journal = new MemoryAgentJournal();
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const allThreeEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const readTool = tool({
      description: 'Read item.',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      execution: 'read',
      invoke: async (input) => {
        const key = (input as { key: string }).key;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 3) releaseBarrier();
        await allThreeEntered;
        // 故意错开返回时机，验证最终消息历史仍按原调用顺序对齐。
        if (key === 'a') await new Promise((r) => setTimeout(r, 15));
        if (key === 'b') await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { key };
      },
    });

    const inference: Inference = {
      infer: async (effect) => {
        if (effect.messages.some((m) => m.role === 'tool')) {
          return { content: 'All read.' };
        }
        const toolName = effect.tools![0]!.name;
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [
            { id: 'c1', name: toolName, input: { key: 'a' } },
            { id: 'c2', name: toolName, input: { key: 'b' } },
            { id: 'c3', name: toolName, input: { key: 'c' } },
          ],
        };
      },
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
    await app.start();
    const agent = await app.agents.create({ id: 'batch-read', instructions: 'Read items.' });

    await agent.prompt('Read a, b, c');

    expect(maxInFlight).toBe(3);
    const createdEffects = (await agent.events())
      .filter((e) => e.fact.scope === 'turn' && e.fact.event.type === 'effect.created')
      .map((e) =>
        e.fact.scope === 'turn' && e.fact.event.type === 'effect.created'
          ? e.fact.event.data.effect.type
          : '',
      );
    expect(createdEffects).toEqual(['INFER', 'CALL_BATCH', 'INFER']);

    const state = await agent.getState();
    const toolMessages = state.messages.filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => ({ id: m.toolCallId, content: m.content }))).toEqual([
      { id: 'c1', content: '{"key":"a"}' },
      { id: 'c2', content: '{"key":"b"}' },
      { id: 'c3', content: '{"key":"c"}' },
    ]);
    expect(state.messages.at(-1)?.content).toBe('All read.');
  });

  it('遇到写操作时立即截断批次，保持写操作单条串行', async () => {
    const journal = new MemoryAgentJournal();
    const executionOrder: string[] = [];

    const readTool = tool({
      description: 'Read.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execution: 'read',
      invoke: async (input) => {
        const id = (input as { id: string }).id;
        executionOrder.push(`read:${id}`);
        return { id };
      },
    });
    const writeTool = tool({
      description: 'Write.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execution: 'write',
      invoke: async (input) => {
        const id = (input as { id: string }).id;
        executionOrder.push(`write:${id}`);
        return { id };
      },
    });

    const inference: Inference = {
      infer: async (effect) => {
        if (effect.messages.some((m) => m.role === 'tool')) {
          return { content: 'Mixed done.' };
        }
        const readName = effect.tools!.find((t) => t.name.endsWith('readItem'))!.name;
        const writeName = effect.tools!.find((t) => t.name.endsWith('writeItem'))!.name;
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [
            { id: 'r1', name: readName, input: { id: '1' } },
            { id: 'r2', name: readName, input: { id: '2' } },
            { id: 'w1', name: writeName, input: { id: '3' } },
            { id: 'r3', name: readName, input: { id: '4' } },
          ],
        };
      },
    };

    const app = createArcher({
      camp: testCamp({
        journal,
        inference,
        builtins: false,
        providers: [provider('fs', { readItem: readTool, writeItem: writeTool })],
      }),
    });
    running.push(app);
    await app.start();
    const agent = await app.agents.create({ id: 'mixed-batch', instructions: 'Mixed ops.' });

    await agent.prompt('Run mixed');

    const createdEffects = (await agent.events())
      .filter((e) => e.fact.scope === 'turn' && e.fact.event.type === 'effect.created')
      .map((e) =>
        e.fact.scope === 'turn' && e.fact.event.type === 'effect.created'
          ? e.fact.event.data.effect.type
          : '',
      );
    expect(createdEffects).toEqual(['INFER', 'CALL_BATCH', 'CALL', 'CALL', 'INFER']);
    expect(executionOrder.slice(2)).toEqual(['write:3', 'read:4']);
  });

  it('只读批次中单项失败只标记该项错误，不影响同行只读结果', async () => {
    const journal = new MemoryAgentJournal();

    const readTool = tool({
      description: 'Read.',
      inputSchema: {
        type: 'object',
        properties: { fail: { type: 'boolean' } },
        required: ['fail'],
      },
      execution: 'read',
      invoke: async (input) => {
        if ((input as { fail: boolean }).fail) throw new Error('Read boom');
        return { ok: true };
      },
    });

    const inference: Inference = {
      infer: async (effect) => {
        if (effect.messages.some((m) => m.role === 'tool')) {
          return { content: 'Handled partial error.' };
        }
        const readName = effect.tools![0]!.name;
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [
            { id: 'c1', name: readName, input: { fail: false } },
            { id: 'c2', name: readName, input: { fail: true } },
          ],
        };
      },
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
    await app.start();
    const agent = await app.agents.create({ id: 'partial-fail', instructions: 'Read.' });

    await agent.prompt('Read two');

    const toolMessages = (await agent.getState()).messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]).toMatchObject({ toolCallId: 'c1', content: '{"ok":true}' });
    expect(toolMessages[0]!.isError).toBeUndefined();
    expect(toolMessages[1]).toMatchObject({ toolCallId: 'c2', isError: true });
    expect(toolMessages[1]!.content).toContain('Read boom');
  });

  it.each([
    { execution: 'write' },
    { execution: 'read', serial: true },
  ] as const)('authorization 中间件拒绝不具备并发资格的调用 (%j)', async (metadata) => {
    const ref = {
      providerId: 'test',
      capabilityId: 'write',
      contractId: 'archer.tool@1',
      revision: 'r1',
    };
    const batch: CallBatchEffect = {
      type: 'CALL_BATCH',
      calls: [
        { target: ref, input: {}, toolCallId: 'c1', toolName: 'test_write' },
        { target: ref, input: {}, toolCallId: 'c2', toolName: 'test_write' },
      ],
    };
    const context: HandlerContext = {
      agentId: 'a1',
      turnId: 't1',
      effectId: 'e1',
      signal: new AbortController().signal,
      now: () => 0,
      inference: { infer: async () => ({ content: '' }) },
      inferenceHistory: [],
      effectRequests: [],
      compactions: [],
      executeInference: async () => {
        throw new Error('unused');
      },
      commitCompaction: async () => {
        throw new Error('unused');
      },
      prepare: async () => null,
      target: null,
      targetError: null,
      batchTargets: [
        {
          ref,
          metadata: { description: 'w', inputSchema: { type: 'object' }, ...metadata },
          invoke: async () => null,
        },
        {
          ref,
          metadata: { description: 'r', inputSchema: { type: 'object' }, execution: 'read' },
          invoke: async () => null,
        },
      ],
      batchErrors: [null, null],
      isStopping: () => false,
    };

    const handler = withAuthorization(async () => ({
      status: 'completed',
      result: { results: [] },
      durationMs: 0,
    }));
    const outcome = await handler(batch as Effect, context);
    expect(outcome).toMatchObject({ status: 'failed', error: { code: 'PERMISSION_DENIED' } });
  });
});
