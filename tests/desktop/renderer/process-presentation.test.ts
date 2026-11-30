/** 展示按执行事实表达目标、失败与归属，不把意图当成结果。 */
import { describe, expect, it } from 'vitest';
import {
  buildItems,
  type TimelineEvent,
  type EffectEntry,
} from '../../../apps/desktop/renderer/src/lib/conversation';
import {
  operationSummary,
  operationDisplay,
  operationState,
  fileChange,
} from '../../../apps/desktop/renderer/src/lib/operation';
import {
  activitySections,
  activityWindow,
  turnPresentations,
} from '../../../apps/desktop/renderer/src/lib/transcript';
import { isPlanDeclaration } from '../../../apps/desktop/renderer/src/lib/task-insights';
function fact(seq: number, turnId: string, type: string, data: unknown): TimelineEvent {
  return {
    id: String(seq),
    agentId: 'a',
    seq,
    ts: seq,
    fact: { scope: 'turn', turnId, turnSeq: seq, event: { type, data } },
  } as TimelineEvent;
}
function command(exitCode: number): EffectEntry {
  return {
    effectId: 'e',
    turnId: 't',
    createdAt: 1,
    attempt: 1,
    effectType: 'CALL',
    effect: {
      type: 'CALL',
      target: {
        providerId: 'test',
        capabilityId: 'operation',
        contractId: 'archer.tool@1',
        revision: 'test-source',
      },
      input: { command: 'pnpm test' },
    },
    end: {
      type: 'effect.completed',
      data: {
        effectId: 'e',
        effectType: 'CALL',
        result: {
          value: {
            metadata: {
              command: {
                command: 'pnpm test',
                cwd: '/project',
                stdout: '',
                stderr: 'Tests failed',
                exitCode,
              },
            },
          },
        },
        durationMs: 50,
        finishedAt: 100,
      },
    },
  };
}
describe('操作展示', () => {
  it('命令调用正常返回也要按非零退出码展示失败', () => {
    expect(operationState(command(1))).toMatchObject({
      tone: 'error',
      label: '命令失败',
      detail: '退出码 1',
    });
    expect(operationState(command(0)).tone).toBe('ok');
    expect(operationSummary(command(1))).toEqual({
      title: '执行命令',
      target: 'pnpm test',
      detail: '/project',
    });
  });
  it('请求里的编辑内容不能伪装成已应用 diff', () => {
    const entry = {
      ...command(0),
      end: undefined,
      effect: {
        type: 'CALL' as const,
        target: {
          providerId: 'test',
          capabilityId: 'edit',
          contractId: 'archer.tool@1',
          revision: 'test-source',
        },
        input: { path: '/src/a.ts', old_string: 'a', new_string: 'b' },
      },
    };
    expect(fileChange(entry)).toBeNull();
    expect(operationSummary(entry)).toMatchObject({ title: '编辑文件', target: '/src/a.ts' });
  });
  it('人工放弃追踪后仍明确保留结果未知', () => {
    expect(operationState({ ...command(0), abandonedReason: '已停止追踪' })).toMatchObject({
      tone: 'warning',
      label: '已放弃追踪',
      detail: expect.stringContaining('仍未知'),
    });
  });
  it('重试清除旧结果并展示新 attempt，不把上一轮未知当作本轮结果', () => {
    const items = buildItems([
      fact(1, 't', 'effect.created', {
        effectId: 'e',
        effect: {
          type: 'CALL',
          target: {
            providerId: 'test',
            capabilityId: 'operation',
            contractId: 'archer.tool@1',
            revision: 'test-source',
          },
          input: 'test',
        },
        createdAt: 1,
      }),
      fact(2, 't', 'effect.started', {
        effectId: 'e',
        effectType: 'CALL',
        attempt: 1,
        startedAt: 2,
      }),
      fact(3, 't', 'effect.unknown', { effectId: 'e', lastKnownStatus: 'started', detectedAt: 3 }),
      fact(4, 't', 'effect.resumed', {
        effectId: 'e',
        attempt: 1,
        kind: 'reconcile_retry',
        resumedAt: 4,
      }),
      fact(5, 't', 'effect.started', {
        effectId: 'e',
        effectType: 'CALL',
        attempt: 2,
        startedAt: 5,
      }),
    ]);
    const item = items[0];
    expect(item).toMatchObject({ kind: 'effect', entry: { attempt: 2, startedAt: 5 } });
    if (item?.kind === 'effect') expect(operationState(item.entry).label).toBe('进行中');
  });
});
describe('Turn 汇总', () => {
  it('多个 Turn 的答案、用量和耗时各自归属，不受其他输入或事件插入影响', () => {
    const events: TimelineEvent[] = [];
    for (const [index, id] of ['t1', 't2'].entries()) {
      const seq = index * 7;
      events.push(fact(seq + 1, id, 'turn.created', { createdAt: seq + 1, allowShell: false }));
      events.push(
        fact(seq + 2, id, 'effect.created', {
          effectId: id,
          createdAt: seq + 2,
          effect: {
            promptPrefixCount: 0,
            type: 'INFER',
            target: {
              providerId: 'inference',
              capabilityId: 'model',
              contractId: 'archer.inference@1',
              revision: 'test',
            },
            messages: [],
            config: { model: id },
          },
        }),
      );
      const request = {
        promptPrefixCount: 0,
        type: 'INFER',
        target: {
          providerId: 'inference',
          capabilityId: 'model',
          contractId: 'archer.inference@1',
          revision: 'test',
        },
        messages: [],
        config: { model: id },
      };
      const result = { content: id, usage: { promptTokens: 10 + index, completionTokens: 3 } };
      events.push(
        fact(seq + 3, id, 'inference.requested', {
          effectId: id,
          requestId: `${id}:r1`,
          purpose: 'agent',
          request,
          requestedAt: seq + 3,
        }),
      );
      events.push(
        fact(seq + 4, id, 'inference.responded', {
          effectId: id,
          requestId: `${id}:r1`,
          result,
          respondedAt: seq + 4,
        }),
      );
      events.push(
        fact(seq + 5, id, 'effect.completed', {
          effectId: id,
          effectType: 'INFER',
          result,
          durationMs: 1,
          finishedAt: seq + 5,
        }),
      );
      events.push(
        fact(seq + 6, id, 'turn.completed', {
          summary: id,
          stopReason: 'done',
          completedAt: seq + 6,
        }),
      );
    }
    const turns = turnPresentations(buildItems(events));
    expect(turns.get('t1')).toMatchObject({
      answer: 't1',
      finalEffectId: 't1',
      startedAt: 1,
      endedAt: 6,
      usage: { promptTokens: 10, completionTokens: 3 },
    });
    expect(turns.get('t2')).toMatchObject({
      answer: 't2',
      models: ['t2'],
      usage: { promptTokens: 11, completionTokens: 3 },
    });
  });
});
describe('模型过程与工具交错展示', () => {
  it('长任务的中间模型输出不会产生最终回复或完成时间', () => {
    const items = buildItems([
      fact(1, 't', 'turn.created', { createdAt: 1, allowShell: false }),
      fact(2, 't', 'effect.created', {
        effectId: 'infer',
        createdAt: 2,
        effect: {
          promptPrefixCount: 0,
          type: 'INFER',
          target: {
            providerId: 'inference',
            capabilityId: 'model',
            contractId: 'archer.inference@1',
            revision: 'test',
          },
          messages: [],
        },
      }),
      fact(3, 't', 'effect.completed', {
        effectId: 'infer',
        effectType: 'INFER',
        result: { content: '接下来检查文件', reasoning: '需要先检查' },
        durationMs: 1,
        finishedAt: 3,
      }),
    ]);
    const turn = turnPresentations(items).get('t');
    expect(turn?.answer).toBeUndefined();
    expect(turn?.endedAt).toBeUndefined();
    expect(turn?.finalEffectId).toBeUndefined();
  });
});

describe('紧凑活动与历史收敛', () => {
  const tool = (seq: number, turnId = 't') => ({
    kind: 'effect' as const,
    seq,
    turnId,
    entry: { ...command(0), effectId: `call${seq}`, turnId },
  });
  const inference = (seq: number) => ({
    ...tool(seq),
    entry: { ...command(0), effectId: `infer${seq}`, effectType: 'INFER' as const },
  });
  it('平铺片段保留推理/工具/回执顺序，补充输入和跨轮活动保持边界', () => {
    const notice = {
      kind: 'notice' as const,
      seq: 3,
      turnId: 't',
      tone: 'info' as const,
      text: '命令授权已调整：完全访问',
    };
    const user = { kind: 'user' as const, seq: 4, label: '引导', text: '补充', at: 4 };
    const input = [tool(1), inference(2), notice, user, tool(5), tool(6, 'other')];
    const before = JSON.stringify(input);
    const sections = activitySections(input);
    expect(sections.map((item) => item.kind)).toEqual(['activity', 'user', 'activity', 'activity']);
    expect(sections[0]).toMatchObject({ seq: 1, items: [input[0], input[1], notice] });
    expect(sections[1]).toBe(user);
    expect(activitySections([input[0]!])[0]?.seq).toBe(sections[0]?.seq);
    expect(JSON.stringify(input)).toBe(before);
  });
  it('当前表单、失败、取消和未知结果始终独立，不受授权已恢复标记影响', () => {
    const item = tool(1);
    expect(activitySections([item], { turnId: 't', effectId: 'call1' })[0]).toBe(item);
    for (const type of ['effect.failed', 'effect.unknown', 'effect.cancelled'] as const) {
      const entry = {
        ...item,
        entry: {
          ...item.entry,
          end: {
            type,
            data: {
              effectId: 'call1',
              effectType: 'CALL',
              error: { message: 'failed' },
              lastKnownStatus: 'started',
              detectedAt: 3,
              finishedAt: 3,
            },
          },
        },
      };
      expect(activitySections([entry])[0]).toBe(entry);
    }
    expect(activitySections([{ ...item, entry: command(1) }])[0]?.kind).toBe('effect');
  });
  it('长任务只收起早期普通调用，保留最近六次调用之前的公开进度和当前推理', () => {
    const items = Array.from({ length: 8 }, (_, i) => [inference(i * 2), tool(i * 2 + 1)]).flat();
    const current = { ...inference(16), entry: { ...inference(16).entry, end: undefined } };
    const input = [...items, current];
    const window = activityWindow(input, false);
    expect(window.earlier.map((item) => item.seq)).toEqual([0, 1, 2, 3]);
    expect(window.recent.map((item) => item.seq)).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    expect([...window.earlier, ...window.recent]).toEqual(input);
    expect(activityWindow(input.slice(0, 4), false).earlier).toHaveLength(0);
  });
  it('仅终态收敛整段，不删除任何记录；未加载开始事实不推断完成', () => {
    const items = [inference(1), tool(2)];
    expect(activityWindow(items, true)).toEqual({ earlier: items, recent: [] });
    expect(activityWindow(items, false)).toEqual({ earlier: [], recent: items });
  });
});

describe('活动声明划分会话阶段', () => {
  const toolTarget = {
    providerId: 'files',
    capabilityId: 'read',
    contractId: 'archer.tool@1',
    revision: 'test-source',
  };
  /** 计划调用从创建到结果提交各占一个序号，计划修订不切分活动。 */
  function planCall(
    seq: number,
    effectId: string,
    steps: { text: string; status: 'pending' | 'in_progress' | 'completed' }[],
  ) {
    const revision = seq > 1 ? 2 : 1;
    return [
      fact(seq, 't', 'effect.created', {
        effectId,
        createdAt: seq,
        effect: {
          type: 'CALL',
          target: { ...toolTarget, capabilityId: 'plan' },
          input: {
            action: revision === 1 ? 'create' : 'update',
            planId: 'work',
            expectedRevision: revision === 1 ? null : 1,
          },
        },
      }),
      fact(seq + 1, 't', 'effect.completed', {
        effectId,
        effectType: 'CALL',
        result: {
          value: { metadata: { plan: { planId: 'work', title: '检查代码', revision, steps } } },
        },
        finishedAt: seq + 1,
        durationMs: 1,
      }),
    ];
  }
  const read = (seq: number, effectId: string) => [
    fact(seq, 't', 'effect.created', {
      effectId,
      createdAt: seq,
      effect: { type: 'CALL', target: toolTarget, input: { path: `/src/${effectId}.ts` } },
    }),
    fact(seq + 1, 't', 'effect.completed', {
      effectId,
      effectType: 'CALL',
      result: { value: { output: 'source' } },
      finishedAt: seq + 1,
      durationMs: 1,
    }),
  ];
  const activities = (events: TimelineEvent[], compact = true) =>
    activitySections(buildItems(events), undefined, compact).filter(
      (section) => section.kind === 'activity',
    );
  const activityCall = (
    seq: number,
    effectId: string,
    activity: {
      activityId: string;
      name: string;
      status: string;
      summary?: string;
      isNew: boolean;
      revision?: number;
    },
    committedAt = seq + 1,
  ): TimelineEvent[] => [
    fact(seq, 't', 'effect.created', {
      effectId,
      createdAt: seq,
      effect: {
        type: 'CALL',
        target: { ...toolTarget, capabilityId: 'activity_update' },
        input: { name: activity.name, status: activity.status },
      },
    }),
    fact(committedAt, 't', 'effect.completed', {
      effectId,
      effectType: 'CALL',
      result: {
        value: {
          output: activity.status,
          metadata: { activity: { revision: activity.revision ?? 1, ...activity } },
        },
      },
      finishedAt: committedAt,
      durationMs: committedAt - seq,
    }),
  ];
  it('普通计划更新不切分活动，显式 Activity 切换才开启新活动', () => {
    const sections = activities([
      ...planCall(1, 'plan', [{ text: '核对现状', status: 'in_progress' }]),
      ...read(3, 'a'),
      ...planCall(5, 'plan-update', [
        { text: '核对现状', status: 'completed' },
        { text: '调整展示', status: 'in_progress' },
      ]),
      ...read(7, 'b'),
      ...activityCall(9, 'act-1', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '核对现状',
        isNew: true,
      }),
      ...read(11, 'c'),
      ...activityCall(13, 'act-2', {
        activityId: 'act-2',
        name: '验证订单系统',
        status: '运行测试',
        isNew: true,
      }),
      ...read(15, 'd'),
    ]);
    expect(
      sections.map((section) => section.kind === 'activity' && section.activity?.name),
    ).toEqual(['实现订单系统', '验证订单系统']);
    expect(sections[0]!.kind === 'activity' && sections[0]!.activity?.settled).toBe(true);
    expect(sections[0]!.kind === 'activity' && sections[0]!.items.map((item) => item.seq)).toEqual([
      1, 3, 5, 7, 11,
    ]);
    expect(sections[1]!.kind === 'activity' && sections[1]!.items.map((item) => item.seq)).toEqual([
      15,
    ]);
  });
  it('刚切换 Activity 但还没有后续操作时，新活动立即成为当前位置', () => {
    const sections = activities([
      ...activityCall(1, 'act-1', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '核对现状',
        isNew: true,
      }),
      ...read(3, 'a'),
      ...activityCall(5, 'act-2', {
        activityId: 'act-2',
        name: '验证订单系统',
        status: '运行测试',
        isNew: true,
      }),
    ]);
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ items: [{ seq: 3 }] });
    expect(sections[1]).toMatchObject({
      seq: 6,
      items: [],
      activity: { activityId: 'act-2', name: '验证订单系统', status: '运行测试' },
    });
  });
  it('计划调用自己的声明行不是操作，阶段内的操作数只数真实调用', () => {
    const sections = activities([
      ...planCall(1, 'plan', [{ text: '核对现状', status: 'in_progress' }]),
      ...read(3, 'a'),
      ...read(5, 'b'),
    ]);
    const rows = sections[0]!.kind === 'activity' ? sections[0]!.items : [];
    expect(
      rows.filter((item) => item.kind === 'effect' && !isPlanDeclaration(item.entry)),
    ).toHaveLength(2);
  });
  it('同一活动内的多条公开正文与 Activity 原位更新不另起一段', () => {
    const prose = (seq: number, effectId: string) => [
      fact(seq, 't', 'effect.created', {
        effectId,
        createdAt: seq,
        effect: {
          type: 'INFER',
          promptPrefixCount: 0,
          target: { ...toolTarget, contractId: 'archer.inference@1' },
          messages: [],
        },
      }),
      fact(seq + 1, 't', 'effect.completed', {
        effectId,
        effectType: 'INFER',
        result: { content: `${effectId} 的说明。` },
        finishedAt: seq + 1,
        durationMs: 1,
      }),
    ];
    const sections = activities([
      ...activityCall(1, 'act-1', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '初始化',
        isNew: true,
      }),
      ...prose(3, 'p1'),
      ...read(5, 'a'),
      ...prose(7, 'p2'),
      ...activityCall(9, 'act-1-upd', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '编写领域模型',
        isNew: false,
        revision: 2,
      }),
      ...prose(11, 'p3'),
      ...read(13, 'b'),
    ]);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      seq: 2,
      activity: { activityId: 'act-1', name: '实现订单系统', status: '编写领域模型' },
      items: [{ seq: 3 }, { seq: 5 }, { seq: 7 }, { seq: 11 }, { seq: 13 }],
    });
  });
  it('人工交互断开工具片段后，后续活动继续引用同一 Activity', () => {
    const sections = activities([
      ...activityCall(1, 'act-1', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '核对现状',
        isNew: true,
      }),
      ...read(3, 'a'),
      fact(5, 't', 'effect.created', {
        effectId: 'ask',
        createdAt: 5,
        effect: {
          type: 'CALL',
          target: { ...toolTarget, capabilityId: 'ask' },
          input: { reason: '如何处理？' },
          interaction: 'human',
        },
      }),
      fact(6, 't', 'effect.suspended', { effectId: 'ask', reason: '等待回答' }),
      ...read(7, 'b'),
    ]);
    expect(
      sections.map((section) => section.kind === 'activity' && section.activity?.name),
    ).toEqual(['实现订单系统', '实现订单系统']);
  });

  it('阶段切换按提交序号放在较早的用户输入之后，同阶段各片段共用最终摘要', () => {
    const switching = activityCall(
      9,
      'verify',
      {
        activityId: 'verify',
        name: '验证',
        status: '运行测试',
        isNew: true,
      },
      11,
    );
    const input = (seq: number): TimelineEvent => ({
      id: `input-${seq}`,
      agentId: 'a',
      seq,
      ts: seq,
      fact: {
        scope: 'agent',
        event: {
          type: 'input.accepted',
          data: { inputId: `i-${seq}`, command: 'followUp', input: '补充要求', receivedAt: seq },
        },
      },
    });
    const beforeCommit = [
      ...read(1, 'before'),
      input(3),
      ...read(4, 'after'),
      ...activityCall(6, 'implement', {
        activityId: 'implement',
        name: '实现',
        status: '已修改代码',
        summary: '保存了修复',
        isNew: true,
      }),
      switching[0]!,
      input(10),
    ];
    expect(
      activitySections(buildItems(beforeCommit), undefined, true).map((section) => section.seq),
    ).toEqual([1, 3, 4, 10]);

    const sections = activitySections(
      buildItems([...beforeCommit, switching[1]!]),
      undefined,
      true,
    );
    expect(sections.map((section) => section.seq)).toEqual([1, 3, 4, 10, 11]);
    const implemented = { name: '实现', summary: '保存了修复', startedAt: 1, endedAt: 11 };
    expect(sections[0]).toMatchObject({ activity: implemented });
    expect(sections[2]).toMatchObject({ activity: implemented });
    expect(sections[4]).toMatchObject({ activity: { name: '验证', startedAt: 11 } });
  });
  it('完整活动视图不按 Activity 切分，分段只在简版对话中成立', () => {
    const events = [
      ...activityCall(1, 'act-1', {
        activityId: 'act-1',
        name: '实现订单系统',
        status: '核对现状',
        isNew: true,
      }),
      ...read(3, 'a'),
    ];
    expect(
      activities(events, false).every(
        (section) => section.kind !== 'activity' || section.activity === undefined,
      ),
    ).toBe(true);
  });

  it('声明结果未知时保留原调用，等待对账期间不创建阶段', () => {
    const [created] = activityCall(1, 'unknown', {
      activityId: 'verify',
      name: '验证',
      status: '运行测试',
      isNew: true,
    });
    const items = buildItems([
      created!,
      fact(2, 't', 'effect.unknown', {
        effectId: 'unknown',
        lastKnownStatus: 'started',
        detectedAt: 2,
      }),
    ]);
    expect(activitySections(items, { turnId: 't', effectId: 'unknown' }, true)).toEqual(items);
  });
});

it('活动文件名优先且完整路径不丢失，目录/搜索图标使用准确语义', () => {
  const entry = (id: string, input: unknown): EffectEntry => ({
    ...command(0),
    end: undefined,
    effect: {
      type: 'CALL',
      target: {
        providerId: 'files',
        capabilityId: id,
        contractId: 'archer.tool@1',
        revision: 'v1',
      },
      input,
    },
  });
  const path = 'src/main/java/domain/model/LongFileName.java';
  expect(operationDisplay(entry('read', { path }))).toMatchObject({
    target: path,
    primary: 'LongFileName.java',
    directory: 'src/main/java/domain/model',
    icon: 'file',
  });
  expect(operationDisplay(entry('list', { path: '/project' })).icon).toBe('folder');
  expect(operationDisplay(entry('glob', { pattern: 'src/**/*.java' }))).toMatchObject({
    primary: 'src/**/*.java',
    icon: 'search',
    directory: undefined,
  });
  expect(operationDisplay(entry('shell', { command: 'cat /a/b' })).primary).toBe('cat /a/b');
});
