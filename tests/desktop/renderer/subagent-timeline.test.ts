// @vitest-environment jsdom
/** 子 Agent 紧凑列表展示、嵌套时间线复用与 SSE 订阅生命周期测试。 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentSummary, Snapshot } from '@archer/contracts';
import type { TimelineEvent } from '../../../apps/desktop/renderer/src/lib/conversation';
import { buildItems } from '../../../apps/desktop/renderer/src/lib/conversation';
import {
  subagentLiveStatus,
  subagentTaskSummary,
} from '../../../apps/desktop/renderer/src/lib/subagent';
import {
  useSubagentTasks,
  type SubagentClientLike,
} from '../../../apps/desktop/renderer/src/hooks/use-subagents';
import { useAgentStreamStore } from '../../../apps/desktop/renderer/src/store/agent-stream';
import { SubagentTaskList } from '../../../apps/desktop/renderer/src/ui/workspace/SubagentList';
import { EventTimeline } from '../../../apps/desktop/renderer/src/ui/workspace/EventTimeline';

function makeTurnEvents(
  agentId: string,
  turnId: string,
  facts: Array<{ type: string; data: unknown }>,
): TimelineEvent[] {
  return facts.map((event, seq) => ({
    id: `${agentId}:${seq + 1}`,
    agentId,
    seq: seq + 1,
    ts: 1000 + seq * 10,
    fact: { scope: 'turn', turnId, turnSeq: seq + 1, event },
  })) as TimelineEvent[];
}

const delegateTarget = {
  providerId: 'subagent',
  capabilityId: 'delegate',
  contractId: 'archer.tool@1',
  revision: 'v1',
};

const readTarget = {
  providerId: 'files',
  capabilityId: 'read',
  contractId: 'archer.tool@1',
  revision: 'v1',
};

describe('子 Agent 前端展示与事件订阅', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const id of Object.keys(useAgentStreamStore.getState().eventsByAgent)) {
      useAgentStreamStore.getState().clear(id);
    }
  });

  it('subagentTaskSummary 去除角色前缀并截断长 Prompt', () => {
    expect(
      subagentTaskSummary(
        '你是资深 DDD 代码审查员。审查订单聚合根与仓储边界实现，不要修改任何文件。\n补充细节',
      ),
    ).toBe('审查订单聚合根与仓储边界实现，不要修改任何文件');

    const long = subagentTaskSummary(
      '检查整个仓库中所有模块之间的循环依赖与接口契约一致性并输出详细报告',
      20,
    );
    expect(long.length).toBeLessThanOrEqual(20);
    expect(long.endsWith('…')).toBe(true);
  });

  it('subagentLiveStatus 从真实事件投影等待、执行工具与终态，不虚构进度', () => {
    const parentEvents = makeTurnEvents('parent-1', 't1', [
      { type: 'turn.created', data: { createdAt: 1000, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'e1',
          createdAt: 1001,
          effect: { type: 'CALL', target: delegateTarget, input: { task: '审查代码' } },
        },
      },
      { type: 'effect.started', data: { effectId: 'e1', effectType: 'CALL', startedAt: 1002 } },
    ]);
    const entry = buildItems(parentEvents).find((i) => i.kind === 'effect')!.entry;

    expect(subagentLiveStatus(entry, []).label).toBe('等待执行');

    const childEvents = makeTurnEvents('sub-1', 't1', [
      { type: 'turn.created', data: { createdAt: 1010, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'c-e1',
          createdAt: 1020,
          effect: { type: 'CALL', target: readTarget, input: { path: 'src/Order.java' } },
        },
      },
      { type: 'effect.started', data: { effectId: 'c-e1', effectType: 'CALL', startedAt: 1021 } },
    ]);
    const active = subagentLiveStatus(entry, childEvents);
    expect(active.tone).toBe('running');
    expect(active.label).toBe('工作中');
    expect(active.activity).toContain('Order.java');
  });

  it('默认隐藏技术标识与统计，展开后复用 EventTimeline compact 展示真实子过程', async () => {
    const childEvents = makeTurnEvents('sub-abc-123', 't1', [
      { type: 'turn.created', data: { createdAt: 2000, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'c-1',
          createdAt: 2010,
          effect: { type: 'CALL', target: readTarget, input: { path: 'src/Order.java' } },
        },
      },
      { type: 'effect.started', data: { effectId: 'c-1', effectType: 'CALL', startedAt: 2011 } },
      {
        type: 'effect.completed',
        data: {
          effectId: 'c-1',
          effectType: 'CALL',
          result: { value: { content: 'class Order {}' } },
          finishedAt: 2020,
          durationMs: 9,
        },
      },
      { type: 'turn.completed', data: { completedAt: 2030 } },
    ]);

    const parentEvents = makeTurnEvents('parent-1', 't1', [
      { type: 'turn.created', data: { createdAt: 1000, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'e1',
          createdAt: 1001,
          effect: {
            type: 'CALL',
            target: delegateTarget,
            input: { task: '你是审查员。审查订单聚合根并给出结论，绝对不要修改代码' },
          },
        },
      },
      { type: 'effect.started', data: { effectId: 'e1', effectType: 'CALL', startedAt: 1002 } },
      {
        type: 'effect.completed',
        data: {
          effectId: 'e1',
          effectType: 'CALL',
          result: {
            value: {
              agentId: 'sub-abc-123',
              turnId: 't1',
              output: '聚合根边界清晰',
              stats: { status: 'completed', durationMs: 320, inferenceSteps: 2, toolCalls: 1 },
            },
          },
          finishedAt: 1322,
          durationMs: 320,
        },
      },
      {
        type: 'effect.created',
        data: {
          effectId: 'e2',
          createdAt: 1400,
          effect: { type: 'CALL', target: delegateTarget, input: { task: '审查测试覆盖率' } },
        },
      },
      { type: 'effect.started', data: { effectId: 'e2', effectType: 'CALL', startedAt: 1401 } },
    ]);

    const entries = buildItems(parentEvents)
      .filter((item) => item.kind === 'effect')
      .map((item) => item.entry);

    const links = new Map([['e1', { childId: 'sub-abc-123', turnId: 't1', events: childEvents }]]);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SubagentTaskList, {
          entries,
          links,
          renderChildTimeline: ({ events, active, agentId }) =>
            createElement(EventTimeline, { compact: true, events, active, agentId }),
        }),
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('子 Agent');
    expect(text).toContain('1 个已完成');
    expect(text).toContain('1 个等待执行');
    expect(text).toContain('审查订单聚合根并给出结论');
    expect(text).toContain('审查测试覆盖率');
    expect(text).toContain('等待执行');
    // 折叠态不出现技术 ID、重复「子 Agent 任务」标题与推理/Token 统计
    expect(text).not.toContain('sub-abc-123');
    expect(text).not.toContain('子 Agent 任务');
    expect(text).not.toContain('2 次推理');
    // 两行布局：标题、次行活动、右对齐耗时与折叠箭头都在触发器中，且默认全部折叠。
    const triggers = container.querySelectorAll('button.subagent-task-trigger');
    expect(triggers.length).toBe(2);
    expect(container.querySelectorAll('.subagent-task-title')).toHaveLength(2);
    expect(container.querySelectorAll('.subagent-task-activity')).toHaveLength(2);
    expect(container.querySelectorAll('.subagent-task-duration')).toHaveLength(2);
    expect(container.querySelectorAll('.subagent-task-trigger .ui-trace-chevron')).toHaveLength(2);
    expect(container.querySelectorAll('.subagent-task-timeline')).toHaveLength(0);
    for (const trigger of triggers) expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // 点击第一个任务展开，校验完整 Prompt、统计与嵌套子 Agent 时间线（Order.java）
    await act(async () => {
      triggers[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const expandedText = container.textContent ?? '';
    expect(expandedText).toContain('sub-abc-123');
    expect(expandedText).toContain('2 次推理');
    // 嵌套复用主 Agent 的 EventTimeline compact 展示子 Turn 过程摘要
    expect(container.querySelector('.subagent-task-timeline .transcript')).not.toBeNull();
    expect(expandedText).toContain('任务已完成');
    expect(triggers[0]!.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('支持迟到关联、历史与 SSE 衔接，并在终态及切换会话时释放订阅', async () => {
    let listCalls = 0;
    let watchAborted = false;
    let pushWatchEvent!: (event: Snapshot<AgentEvent>) => void;
    let finishWatch!: () => void;

    const childSummary: Snapshot<AgentSummary> = {
      id: 'sub-live-1',
      title: 'Sub',
      owner: {
        requestKey: 'rk-1',
        requestId: 'e1:0',
        source: { kind: 'agent', agentId: 'parent-1', turnId: 't1' },
        input: '检查目录',
        allowShell: false,
        commandMode: 'ask',
        limits: {},
      },
      activeTurnId: 't1',
      seq: 1,
      queuePaused: false,
      createdAt: 1000,
      updatedAt: 1001,
    } as Snapshot<AgentSummary>;

    const mockClient: SubagentClientLike = {
      list: async () => {
        listCalls += 1;
        // 第一次尚未创建完成，第二次才返回子 Agent
        return listCalls >= 2 ? [childSummary] : [];
      },
      events: async (_id, opts) => {
        if (opts?.afterSeq !== undefined) return [];
        return makeTurnEvents('sub-live-1', 't1', [
          { type: 'turn.created', data: { createdAt: 1005, allowShell: false } },
        ]);
      },
      watch: (_id, opts) => ({
        async *[Symbol.asyncIterator]() {
          opts.signal?.addEventListener('abort', () => {
            watchAborted = true;
          });
          const next = await new Promise<Snapshot<AgentEvent> | null>((resolve) => {
            pushWatchEvent = (ev) => resolve(ev);
            finishWatch = () => resolve(null);
          });
          if (next) yield next;
        },
      }),
    };

    const parentEvents = makeTurnEvents('parent-1', 't1', [
      { type: 'turn.created', data: { createdAt: 1000, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'e1',
          createdAt: 1001,
          effect: {
            type: 'CALL',
            target: delegateTarget,
            input: { tasks: [{ task: '检查目录' }] },
          },
        },
      },
      { type: 'effect.started', data: { effectId: 'e1', effectType: 'CALL', startedAt: 1002 } },
    ]);
    const entries = buildItems(parentEvents)
      .filter((item) => item.kind === 'effect')
      .map((item) => item.entry);

    let latestLinks: ReadonlyMap<string, { childId?: string; events: readonly TimelineEvent[] }> =
      new Map();

    function Harness({ agentId }: { agentId: string }) {
      latestLinks = useSubagentTasks({ agentId, entries, client: mockClient });
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(Harness, { agentId: 'parent-1' }));
    });
    expect(listCalls).toBe(1);
    expect(latestLinks.get('e1:0')?.childId).toBeUndefined();

    // 等待一次有界重查（400ms）后关联到 sub-live-1 并加载历史事件 + 开启 watch
    await vi.waitFor(
      () => {
        expect(listCalls).toBeGreaterThanOrEqual(2);
        expect(latestLinks.get('e1:0')?.childId).toBe('sub-live-1');
        expect(latestLinks.get('e1:0')?.events.length).toBe(1);
      },
      { timeout: 2000 },
    );

    // 推送一条实时终态事件，验证写入 store 并正常结束 watch
    await act(async () => {
      pushWatchEvent(
        makeTurnEvents('sub-live-1', 't1', [
          { type: 'turn.completed', data: { completedAt: 1050 } },
        ]).map((e, i) => ({ ...e, seq: 2 + i }))[0]!,
      );
    });

    await vi.waitFor(() => {
      expect(latestLinks.get('e1:0')?.events.length).toBe(2);
    });

    // 切换主会话，确保清理机制不会泄漏且历史缓存保留
    await act(async () => {
      root.render(createElement(Harness, { agentId: 'parent-2' }));
    });
    finishWatch?.();
    expect(useAgentStreamStore.getState().eventsByAgent['sub-live-1']?.length).toBe(2);
    expect(watchAborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('LiveActivity 运行中渲染批量 3 个并发子任务，不隐藏到 OperationCard', async () => {
    const parentEvents: TimelineEvent[] = [
      {
        id: 'parent-live:1',
        agentId: 'parent-live',
        seq: 1,
        ts: 1000,
        fact: {
          scope: 'agent',
          event: {
            type: 'input.accepted',
            data: {
              inputId: 'in-1',
              requestId: 'req-1',
              command: 'send',
              input: '请并发审查三个模块',
              allowShell: false,
              commandMode: 'ask',
              receivedAt: 1000,
            },
          },
        },
      } as TimelineEvent,
      {
        id: 'parent-live:2',
        agentId: 'parent-live',
        seq: 2,
        ts: 1001,
        fact: {
          scope: 'turn',
          turnId: 't1',
          turnSeq: 1,
          event: {
            type: 'turn.created',
            data: { inputId: 'in-1', createdAt: 1001, allowShell: false },
          },
        },
      } as TimelineEvent,
      {
        id: 'parent-live:3',
        agentId: 'parent-live',
        seq: 3,
        ts: 1005,
        fact: {
          scope: 'turn',
          turnId: 't1',
          turnSeq: 2,
          event: {
            type: 'effect.created',
            data: {
              effectId: 'e-batch',
              createdAt: 1005,
              effect: {
                type: 'CALL',
                target: delegateTarget,
                input: {
                  tasks: [
                    { task: '审查订单聚合根' },
                    { task: '审查仓储接口' },
                    { task: '审查测试覆盖率' },
                  ],
                },
              },
            },
          },
        },
      } as TimelineEvent,
      {
        id: 'parent-live:4',
        agentId: 'parent-live',
        seq: 4,
        ts: 1006,
        fact: {
          scope: 'turn',
          turnId: 't1',
          turnSeq: 3,
          event: {
            type: 'effect.started',
            data: { effectId: 'e-batch', effectType: 'CALL', startedAt: 1006 },
          },
        },
      } as TimelineEvent,
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(EventTimeline, {
          compact: true,
          events: parentEvents,
          active: true,
          displayTime: 2000,
        }),
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('子 Agent');
    expect(text).toContain('3 个等待执行');
    expect(text).toContain('审查订单聚合根');
    expect(text).toContain('审查仓储接口');
    expect(text).toContain('审查测试覆盖率');
    expect(text).toContain('正在等待子 Agent 返回结果');
    expect(text).not.toContain('正在等待能力返回结果');
    expect(text).not.toContain('进行中 · 子 Agent 任务');
    expect(container.querySelectorAll('.subagent-task-row')).toHaveLength(3);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('区分未创建 Agent 的参数校验失败，优先使用 title，且失败详情默认折叠', async () => {
    const rawZodError = JSON.stringify(
      [{ expected: 'array', code: 'invalid_type', path: ['tasks'] }],
      null,
      2,
    );
    const parentEvents = makeTurnEvents('parent-mix', 't1', [
      { type: 'turn.created', data: { createdAt: 1000, allowShell: false } },
      {
        type: 'effect.created',
        data: {
          effectId: 'e-bad-1',
          createdAt: 1001,
          effect: {
            type: 'CALL',
            target: delegateTarget,
            input: { task: '只读审查，禁止修改任何文件' },
          },
        },
      },
      {
        type: 'effect.failed',
        data: {
          effectId: 'e-bad-1',
          effectType: 'CALL',
          error: { code: 'PROVIDER_ERROR', message: rawZodError },
          finishedAt: 1010,
          durationMs: 9,
        },
      },
      {
        type: 'effect.created',
        data: {
          effectId: 'e-bad-2',
          createdAt: 1011,
          effect: {
            type: 'CALL',
            target: delegateTarget,
            input: { task: '只读审查，禁止修改任何文件' },
          },
        },
      },
      {
        type: 'effect.failed',
        data: {
          effectId: 'e-bad-2',
          effectType: 'CALL',
          error: { code: 'PROVIDER_ERROR', message: rawZodError },
          finishedAt: 1019,
          durationMs: 8,
        },
      },
      {
        type: 'effect.created',
        data: {
          effectId: 'e-good',
          createdAt: 1020,
          effect: {
            type: 'CALL',
            target: delegateTarget,
            input: {
              tasks: [
                {
                  title: '基础设施与事务审查',
                  task: '只读审查，禁止修改任何文件。项目 ddd-demo。',
                },
                {
                  title: '测试与工程配置审查',
                  task: '只读审查，禁止修改任何文件。项目 ddd-demo。',
                },
              ],
            },
          },
        },
      },
      { type: 'effect.started', data: { effectId: 'e-good', effectType: 'CALL', startedAt: 1021 } },
    ]);

    const entries = buildItems(parentEvents)
      .filter((item) => item.kind === 'effect')
      .map((item) => item.entry);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SubagentTaskList, {
          entries,
          links: new Map(),
          renderChildTimeline: () => null,
        }),
      );
    });

    const text = container.textContent ?? '';
    expect(text).toContain('2 个等待执行 · 2 次派发失败');
    expect(text).toContain('基础设施与事务审查');
    expect(text).toContain('测试与工程配置审查');
    expect(text).toContain('2 次委托参数校验失败');
    // 原始 JSON 异常与完整 Prompt 默认折叠不展示
    expect(text).not.toContain('invalid_type');
    expect(text).not.toContain('只读审查，禁止修改任何文件');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
