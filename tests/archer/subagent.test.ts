/** 受限子 Agent 委托：子会话只见只读能力、拥有独立日志、支持并发只读派发。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Archer, Inference } from '@archer/contracts';
import { createCamp, offer, provider, tool, INFERENCE, JOURNAL, TOOL } from '@archer/camp';
import { createArcher, createSubagentProvider } from '@archer/runtime';
import { MemoryAgentJournal } from '@archer/storage';

const running: Archer[] = [];
afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

describe('Subagent 委托 Provider', () => {
  it('子 Agent 只能看到裁剪后的只读工具，且不污染父会话日志', async () => {
    const parentJournal = new MemoryAgentJournal();
    const seenChildTools: string[][] = [];

    const inference: Inference = {
      infer: async (effect) => {
        const toolNames = (effect.tools ?? []).map((t) => t.name);
        // 区分父 Agent 与子 Agent：父 Agent 看得到 subagent_delegate，子 Agent 看不到
        if (toolNames.includes('subagent_delegate')) {
          const toolMsg = effect.messages.find((m) => m.role === 'tool');
          if (toolMsg) {
            return { content: `Parent got: ${toolMsg.content}` };
          }
          return {
            content: '',
            stopReason: 'toolUse',
            toolCalls: [
              { id: 'del-1', name: 'subagent_delegate', input: { task: 'Inspect config' } },
            ],
          };
        }

        // 子 Agent 推理分支
        seenChildTools.push(toolNames);
        const toolMsg = effect.messages.find((m) => m.role === 'tool');
        if (toolMsg) {
          return {
            content: `Child summary: ${toolMsg.content}`,
            usage: { promptTokens: 20, completionTokens: 5 },
          };
        }
        return {
          content: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: 'c-read', name: 'fs_read', input: { path: 'package.json' } }],
          usage: { promptTokens: 10, completionTokens: 3 },
        };
      },
    };

    const camp: Awaited<ReturnType<typeof createCamp>> = await createCamp({
      providers: [
        provider('fs', {
          read: tool({
            description: 'Read.',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
            execution: 'read',
            invoke: async (input) => `contents of ${(input as { path: string }).path}`,
          }),
          write: tool({
            description: 'Write.',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
            execution: 'write',
            invoke: async () => 'should-not-run',
          }),
        }),
        provider('journal', {
          agents: offer(JOURNAL, { description: 'Parent journal' }, parentJournal),
        }),
        provider('ai', {
          model: offer(INFERENCE, { description: 'Model' }, inference),
        }),
        createSubagentProvider({
          id: 'subagent',
          camp: () => camp,
          scope: { readOnlyTools: true },
        }),
      ],
    });

    const app = createArcher({ camp });
    running.push(app);
    await app.start();

    const parent = await app.agents.create({ id: 'parent', instructions: 'Coordinate.' });
    await parent.prompt('Please inspect package.json via subagent');

    // 子 Agent 只看到 fs_read，看不到 fs_write 和 subagent_delegate
    expect(seenChildTools.length).toBeGreaterThanOrEqual(1);
    for (const tools of seenChildTools) {
      expect(tools).toEqual(['fs_read']);
    }

    const parentState = await parent.getState();
    expect(parentState.messages.at(-1)?.content).toContain('Child summary:');
    const result = (await parent.events()).flatMap((event) => {
      const fact = event.fact.event;
      return fact.type === 'effect.completed' && fact.data.effectType === 'CALL'
        ? [fact.data.result.value]
        : [];
    });
    expect(result).toContainEqual(
      expect.objectContaining({
        stats: {
          status: 'completed',
          stopReason: 'respond',
          durationMs: expect.any(Number),
          inferenceSteps: 2,
          inferenceRequests: 2,
          toolCalls: 1,
          usage: { reportedRequests: 2, unknownRequests: 0, promptTokens: 30, completionTokens: 8 },
        },
      }),
    );
    // 父日志里只存在 parent 这一个 Agent ID
    expect(await parentJournal.ids()).toEqual(['parent']);
  });
});

/** 直接调用 Provider 以控制非协作能力的结束时机，验证取消不会提前释放子任务。 */
async function delegation(inference: Inference, maxInferenceSteps = 12) {
  const camp: Awaited<ReturnType<typeof createCamp>> = await createCamp({
    providers: [
      provider('ai', { model: offer(INFERENCE, { description: 'Model' }, inference) }),
      createSubagentProvider({ camp: () => camp, maxInferenceSteps }),
    ],
  });
  const entry = camp.list(TOOL)[0]!;
  return { camp, delegate: camp.resolve(entry.ref, TOOL).implementation };
}

it('缺失用量保持未知，达到步数上限保留失败原因和统计', async () => {
  const { camp, delegate } = await delegation({ infer: async () => ({ content: '' }) }, 1);
  try {
    await expect(
      delegate.invoke({ task: 'Inspect' }, { signal: camp.signal }),
    ).rejects.toMatchObject({
      details: {
        stats: {
          status: 'failed',
          inferenceSteps: 1,
          inferenceRequests: 1,
          usage: { reportedRequests: 0, unknownRequests: 1 },
        },
      },
    });
  } finally {
    await camp.close();
  }
});

it('父调用取消后等待不响应取消的子能力结束，且不返回成功结果', async () => {
  let release!: () => void;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let observedAbort = false;
  const { camp, delegate } = await delegation({
    infer: async (_effect, signal) => {
      signal.addEventListener(
        'abort',
        () => {
          observedAbort = true;
        },
        { once: true },
      );
      entered();
      await finished;
      return { content: 'Late answer' };
    },
  });
  const controller = new AbortController();
  let settled = false;
  const result = delegate
    .invoke({ task: 'Inspect' }, { signal: controller.signal })
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    .finally(() => {
      settled = true;
    });
  try {
    await started;
    controller.abort();
    await vi.waitFor(() => expect(observedAbort).toBe(true));
    expect(settled).toBe(false);
    release();
    expect(await result).toMatchObject({
      error: {
        code: 'ABORTED',
        details: {
          stats: { status: 'completed', durationMs: expect.any(Number) },
        },
      },
    });
  } finally {
    release();
    await result;
    await camp.close();
  }
});

it('取消真实父 Turn 会传播到子推理，待清理后父 Turn 才终结为取消', async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    release = resolve;
  });
  let aborted = false;
  const camp: Awaited<ReturnType<typeof createCamp>> = await createCamp({
    providers: [
      provider('journal', {
        agents: offer(JOURNAL, { description: 'Journal' }, new MemoryAgentJournal()),
      }),
      provider('ai', {
        model: offer(
          INFERENCE,
          { description: 'Model' },
          {
            infer: async (effect, signal) => {
              if (effect.tools?.some((tool) => tool.name === 'subagent_delegate')) {
                return {
                  content: '',
                  stopReason: 'toolUse',
                  toolCalls: [
                    { id: 'delegate', name: 'subagent_delegate', input: { task: 'Inspect' } },
                  ],
                };
              }
              signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                },
                { once: true },
              );
              entered();
              await finish;
              return { content: 'Late answer' };
            },
          },
        ),
      }),
      createSubagentProvider({ camp: () => camp }),
    ],
  });
  const app = createArcher({ camp });
  await app.start();
  const parent = await app.agents.create({ id: 'cancel-parent', instructions: 'Coordinate.' });
  try {
    const turn = await parent.send('Inspect via child');
    await started;
    await parent.abort();
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect((await parent.turns.get(turn.turnId!))?.status).toBe('cancelling');
    release();
    await expect(parent.wait(turn.turnId!)).rejects.toMatchObject({ code: 'TURN_CANCELLED' });
    expect((await parent.getState()).messages.at(-1)?.content).not.toBe('Late answer');
  } finally {
    release();
    await app.stop();
    await camp.close();
  }
});
