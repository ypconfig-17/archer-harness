// @vitest-environment jsdom
/** 执行流按真实顺序呈现，人工交互与计划只使用已提交事实。 */
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { EventTimeline } from '../../../apps/desktop/renderer/src/ui/workspace/EventTimeline';
import { useProgress } from '../../../apps/desktop/renderer/src/store/progress';
import { CurrentPlan } from '../../../apps/desktop/renderer/src/ui/workspace/CurrentPlan';
import {
  buildItems,
  type TimelineEvent,
} from '../../../apps/desktop/renderer/src/lib/conversation';
import { planRecords } from '../../../apps/desktop/renderer/src/lib/task-insights';

const target = {
  providerId: 'files',
  capabilityId: 'read',
  contractId: 'archer.tool@1',
  revision: 'v2',
};
function events(facts: { type: string; data: unknown }[]): TimelineEvent[] {
  return facts.map((event, seq) => ({
    id: `a:${seq}`,
    agentId: 'a',
    seq,
    ts: seq,
    fact: { scope: 'turn', turnId: 't', turnSeq: seq, event },
  })) as TimelineEvent[];
}
function call(effectId: string, input: unknown = {}, interaction?: 'human') {
  return {
    type: 'effect.created',
    data: {
      effectId,
      createdAt: 1,
      effect: { type: 'CALL', target, input, ...(interaction ? { interaction } : {}) },
    },
  };
}
function done(effectId: string, value: unknown) {
  return {
    type: 'effect.completed',
    data: { effectId, effectType: 'CALL', result: { value }, finishedAt: 2, durationMs: 1 },
  };
}
const infer = (effectId: string, content: string) => [
  {
    type: 'effect.created',
    data: {
      effectId,
      createdAt: 1,
      effect: {
        type: 'INFER',
        target: { ...target, contractId: 'archer.inference@1' },
        messages: [],
        promptPrefixCount: 0,
      },
    },
  },
  {
    type: 'effect.completed',
    data: { effectId, effectType: 'INFER', result: { content }, finishedAt: 2 },
  },
];
const suspended = {
  type: 'effect.suspended',
  data: { effectId: 'ask', reason: '失败后如何处理？' },
};
const render = (facts: TimelineEvent[], pending = false) =>
  renderToStaticMarkup(
    createElement(EventTimeline, {
      events: facts,
      active: pending,
      ...(pending
        ? {
            pendingInteraction: {
              turnId: 't',
              effectId: 'ask',
              content: createElement('section', { 'aria-label': '等待你的回答' }, '回答表单'),
            },
          }
        : {}),
    }),
  );

it('询问在两段活动之间，回答后原位折叠且任务完成后仍可查看', () => {
  const facts = [
    ...infer('analysis', '先检查现有实现。'),
    call('read', { path: '/src/a.ts' }),
    done('read', { output: 'source' }),
    call('ask', { reason: '失败后如何处理？', options: ['终止', '继续'] }, 'human'),
    suspended,
  ];
  const pending = render(events(facts), true);
  expect(pending.indexOf('先检查现有实现')).toBeLessThan(pending.indexOf('读取文件'));
  expect(pending.indexOf('读取文件')).toBeLessThan(pending.indexOf('回答表单'));
  expect(pending.match(/回答表单/g)).toHaveLength(1);
  expect(pending).not.toContain('execution-stage-footer');
  const completed = render(
    events([
      ...facts,
      { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
      done('ask', { approved: true, response: '终止' }),
      ...infer('continue', '按你的选择继续处理。'),
      ...infer('final', '最终结果。'),
      { type: 'turn.completed', data: { summary: '最终结果。', completedAt: 3 } },
    ]),
  );
  expect(completed).toContain('class="archer-interaction-record"');
  expect(completed).toContain('已回答');
  expect(completed).not.toContain('已同意');
  expect(completed).not.toContain('回答表单');
  expect(completed.indexOf('已回答')).toBeLessThan(completed.indexOf('按你的选择继续处理'));
  expect(completed.match(/最终结果。/g)).toHaveLength(1);
  expect(completed).toContain('先检查现有实现');
});

it('命令授权记录使用独立语义，批准不等于命令执行成功', () => {
  const markup = render(
    events([
      call('ask', { command: 'pnpm test' }),
      suspended,
      { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
      {
        type: 'effect.started',
        data: { effectId: 'ask', effectType: 'CALL', attempt: 1, startedAt: 2 },
      },
      {
        type: 'effect.failed',
        data: { effectId: 'ask', effectType: 'CALL', error: { message: 'failed' } },
      },
    ]),
  );
  expect(markup).toContain('已授权本次命令');
  expect(markup).toContain('执行失败');
  expect(markup).not.toContain('已回答');
});

it('未知结果的对账在原操作处展示，缺少创建事实时明确加载边界且保留操作入口', () => {
  const unknown = events([
    call('ask', { command: 'write' }),
    { type: 'effect.unknown', data: { effectId: 'ask', lastKnownStatus: 'started' } },
  ]);
  expect(render(unknown, true)).toContain('回答表单');
  expect(render(unknown, true)).not.toContain('当前询问的起始记录尚未加载');
  expect(render([], true)).toContain('当前询问的起始记录尚未加载');
  expect(render([], true)).toContain('回答表单');
});

it('状态更新不堆叠计划节点，修订与下一份计划分别保留，历史可读最新阶段', () => {
  const plan = (revision: number, texts: string[], planId = 'a', completed = false) => ({
    metadata: {
      plan: {
        planId,
        title: planId,
        revision,
        steps: texts.map((text) => ({ text, status: completed ? 'completed' : 'pending' })),
      },
    },
  });
  const facts = events([
    call('p1'),
    done('p1', plan(1, ['分析'])),
    call('p2'),
    done('p2', plan(2, ['分析'], 'a', true)),
    call('p3'),
    done('p3', plan(3, ['分析', '验证'], 'a', true)),
    call('p4'),
    done('p4', plan(1, ['资源读取'], 'b')),
  ]);
  const records = planRecords(
    buildItems(facts).flatMap((item) => (item.kind === 'effect' ? [item.entry] : [])),
  );
  expect([...records.values()].map((record) => record.kind)).toEqual([
    'created',
    'progress',
    'revised',
    'created',
  ]);
  const markup = render(facts);
  expect(markup.match(/>(?:已创建计划|计划已完成) · /g)).toHaveLength(2);
  expect(markup.match(/>已调整计划 · /g)).toHaveLength(1);
  expect(markup).toContain('计划更新记录');
  expect(markup).toContain('3 个版本');
  expect(markup).not.toContain('次计划声明</summary>');
  expect(markup).toContain('计划更新记录');
  expect(markup).toContain('第 1 版');
  expect(markup).toContain('第 3 版');
  expect(markup).toContain('已完成');
});

it('加载窗口从进度更新开始时，不冒充新建计划或结构修订', () => {
  const markup = render(
    events([
      call('partial'),
      done('partial', {
        metadata: {
          plan: {
            planId: 'a',
            title: '部分历史',
            revision: 4,
            steps: [{ text: '核对结果', status: 'in_progress' }],
          },
        },
      }),
    ]),
  );
  expect(markup).toContain('已加载计划声明');
  expect(markup).toContain('创建及更早的声明尚未加载');
  expect(markup).not.toContain('已创建计划');
  expect(markup).not.toContain('已调整计划');
});

it('普通工具直接显示短行，失败操作独立可见，不生成工具组折叠树', () => {
  const successful = [
    call('a', { path: '/src/pom.xml' }),
    done('a', { output: 'config' }),
    call('b', { path: '/src/SharedKernel.java' }),
    done('b', { output: 'source' }),
  ];
  const markup = render(events(successful));
  expect(markup).toContain('pom.xml');
  expect(markup).toContain('SharedKernel.java');
  expect(markup.match(/data-slot="trace-collapsible"/g)).toHaveLength(2);
  expect(markup).not.toContain('tool-activity');
  expect(markup).not.toContain('process-flow');
  const failed = render(
    events([
      ...successful.slice(0, 3),
      {
        type: 'effect.failed',
        data: { effectId: 'b', effectType: 'CALL', error: { message: 'denied' } },
      },
      { type: 'turn.failed', data: { error: { message: 'failed' }, completedAt: 3 } },
    ]),
  );
  expect(failed).toContain('SharedKernel.java');
  expect(failed.indexOf('执行失败')).toBeGreaterThan(failed.indexOf('SharedKernel.java'));
});

it('普通思考不逐次占行，公开进度与最终答复不重复，终态过程进入轻量记录', () => {
  const facts = [
    ...infer('a', '先检查目录。'),
    call('read', { path: '/src/a.ts' }),
    done('read', { output: 'source' }),
    ...infer('b', '接下来验证。'),
    ...infer('final', '最终结果。'),
    { type: 'turn.completed', data: { summary: '最终结果。', completedAt: 3 } },
  ];
  const markup = render(events(facts));
  expect(markup).toContain('class="activity-history"');
  expect(markup.indexOf('先检查目录')).toBeLessThan(markup.indexOf('读取文件'));
  expect(markup.indexOf('读取文件')).toBeLessThan(markup.indexOf('接下来验证'));
  expect(markup.match(/最终结果。/g)).toHaveLength(1);
  expect(markup).not.toContain('process-note');
  expect(markup).not.toContain('process-flow');
  expect(markup).not.toContain('仅已加载记录</small></summary><div class="activity-rows"></div>');
});

it('推理按原序生成单行入口，不再汇总到活动末尾，部分历史显示范围', () => {
  const withReasoning = (id: string, content: string) => [
    infer(id, content)[0],
    {
      type: 'effect.completed',
      data: {
        effectId: id,
        effectType: 'INFER',
        result: { content, reasoning: `reasoning-${id}` },
        finishedAt: 2,
      },
    },
  ];
  const markup = render(
    events([
      ...withReasoning('a', '进度一'),
      ...withReasoning('b', '进度二'),
      { type: 'turn.completed', data: { summary: '其他结果', completedAt: 3 } },
    ] as { type: string; data: unknown }[]),
  );
  // 每次推理各有一个"思考记录"入口，保持事件原序，不汇总到活动末尾。
  expect(markup.match(/data-slot="trace-title"[^>]*>思考记录/g)).toHaveLength(2);
  expect(markup).not.toContain('activity-reasoning');
  expect(markup.indexOf('进度一')).toBeLessThan(markup.indexOf('进度二'));
  expect(markup).toContain('过程记录');
  expect(markup).toContain('仅已加载记录');
});

it('推理结果未知时，对账表单同样原位可见，不被模型类型分支吞掉', () => {
  const markup = render(
    events([
      infer('ask', '')[0]!,
      {
        type: 'effect.unknown',
        data: { effectId: 'ask', lastKnownStatus: 'started', detectedAt: 3 },
      },
    ]),
    true,
  );
  expect(markup.match(/回答表单/g)).toHaveLength(1);
  expect(markup).not.toContain('当前询问的起始记录尚未加载');
});

it('思考与工具按效果顺序交错，最终答复不在单行活动中重复', () => {
  const markup = render(
    events([
      infer('thinking', '')[0]!,
      {
        type: 'effect.completed',
        data: {
          effectId: 'thinking',
          effectType: 'INFER',
          result: { content: '', reasoning: '先检查目录\n再定位文件' },
          finishedAt: 2,
        },
      },
      call('read', { path: '/a/b/LongFile.java' }),
      done('read', { output: 'source' }),
      ...infer('progress', '接下来核对测试'),
      ...infer('final', '最终答复'),
      { type: 'turn.completed', data: { summary: '最终答复', completedAt: 3 } },
    ]),
  );
  expect(markup.indexOf('先检查目录 再定位文件')).toBeLessThan(markup.indexOf('LongFile.java'));
  expect(markup.indexOf('LongFile.java')).toBeLessThan(markup.indexOf('接下来核对测试'));
  expect(markup.replace(/<[^>]*>/g, '').match(/最终答复/g)).toHaveLength(1);
  expect(markup).not.toContain('思考记录 ·');
});

function renderCompact(facts: TimelineEvent[], active = false) {
  return renderToStaticMarkup(
    createElement(EventTimeline, { events: facts, active, compact: true }),
  );
}

const originalGetAnimations = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');

beforeAll(() => {
  // JSDOM 没有动画引擎；滚动原语查询时返回空列表，保持没有在途动画的语义。
  Object.defineProperty(Element.prototype, 'getAnimations', {
    configurable: true,
    value: () => [],
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // JSDOM 不执行布局；此处只补齐代码预览依赖的浏览器接口，不模拟尺寸回调。
  // 保留真实 Pierre 渲染，才能发现展开历史时的组件异常。
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (originalGetAnimations) {
    Object.defineProperty(Element.prototype, 'getAnimations', originalGetAnimations);
  } else {
    Reflect.deleteProperty(Element.prototype, 'getAnimations');
  }
});

/** 经真实点击展开过程，覆盖关闭时未挂载、展开时保留记录顺序两个边界。 */
async function expandedHistory(
  facts: TimelineEvent[],
  preferTab: 'operations' | 'plans' = 'operations',
) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(createElement(EventTimeline, { events: facts, active: false, compact: true })),
    );
    const pills = [...host.querySelectorAll<HTMLButtonElement>('.completed-summary-pill')];
    const triggers = [
      ...host.querySelectorAll<HTMLButtonElement>('button[data-slot="trace-collapsible-trigger"]'),
    ];
    const trigger =
      (preferTab === 'plans'
        ? pills.find((node) => node.textContent?.includes('计划'))
        : pills.find(
            (node) => node.textContent?.includes('操作') || node.textContent?.includes('查看过程'),
          )) ??
      host.querySelector<HTMLButtonElement>(
        '.activity-live button[data-slot="trace-collapsible-trigger"]',
      ) ??
      triggers.find((node) => node.textContent?.includes('复核前候选答复')) ??
      triggers.find((node) => node.textContent?.includes('工具活动')) ??
      triggers[0];
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => trigger!.click());
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    // 只检查外层摘要会漏掉代码组件崩溃；已挂载预览必须产生实际阅读内容。
    for (const preview of host.querySelectorAll('diffs-container')) {
      expect(preview.shadowRoot?.querySelector('pre[data-file], pre[data-diff]')).toBeTruthy();
    }
    return host.innerHTML;
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

function planFacts(
  steps: { text: string; status: 'pending' | 'in_progress' | 'completed' }[],
  revision = 1,
  explanation?: string,
) {
  return [
    call('plan', { action: 'create', planId: 'work', expectedRevision: null }),
    done('plan', {
      metadata: { plan: { planId: 'work', title: '检查代码', revision, steps, explanation } },
    }),
  ];
}

it('运行中展示当前计划，终态用单一折叠入口回看最后一次声明', async () => {
  const facts = planFacts(
    [
      { text: '分析代码', status: 'completed' },
      { text: '校验结果', status: 'in_progress' },
    ],
    1,
    '代码分析已完成。',
  );
  const running = renderCompact(events(facts), true);
  expect(running).toContain('current-plan-dock');
  expect(running).not.toContain('计划事件');

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: false,
          events: events([
            ...facts,
            call('read'),
            done('read', { output: '读取结果' }),
            { type: 'turn.completed', data: { completedAt: 3, summary: '完成' } },
          ]),
        }),
      ),
    );

    expect(host.querySelector('.turn-outcome-status')).toBeNull();
    expect(host.querySelector('.turn-outcome-bar')?.textContent).not.toContain('部分完成');
    const plan = [...host.querySelectorAll<HTMLButtonElement>('.turn-outcome-chip')].find(
      (button) => button.textContent?.includes('计划') && button.textContent?.includes('1/2'),
    )!;
    expect(plan.textContent).not.toContain('检查代码');
    expect(plan.textContent).not.toContain('模型声明');
    expect(plan.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('.turn-outcome-drawer')).toBeNull();

    await act(async () => plan.click());
    expect(plan.getAttribute('aria-expanded')).toBe('true');
    const panel = host.querySelector('.turn-outcome-drawer')!;
    expect(panel.textContent).toContain('检查代码');
    expect(panel.textContent).toContain('模型声明');
    expect(panel.querySelector('li[data-status="stopped"]')?.textContent).toBe('已停止：校验结果');
    // 计划更新说明默认收起，只有主动展开后才展示原文。
    expect(panel.textContent).not.toContain('代码分析已完成。');
    const explanation = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.includes('更新说明'),
    )!;
    await act(async () => explanation.click());
    expect(panel.textContent).toContain('代码分析已完成。');

    const records = host.querySelector<HTMLButtonElement>('.turn-outcome-work')!;
    expect(records.textContent).not.toContain('项操作');
    expect(records.getAttribute('aria-label')).toContain('1 项操作');
    await act(async () => records.click());
    expect(plan.getAttribute('aria-expanded')).toBe('false');
    expect(records.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('.turn-outcome-drawer')?.textContent).not.toContain('计划事件');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('展开过程后纯进度更新不新增计划事件行，结构修订才多一行', async () => {
  const facts = events([
    ...planFacts([{ text: '分析代码', status: 'pending' }]),
    call('p2'),
    done('p2', {
      metadata: {
        plan: {
          planId: 'work',
          title: '检查代码',
          revision: 2,
          steps: [{ text: '分析代码', status: 'completed' }],
        },
      },
    }),
    call('p3'),
    done('p3', {
      metadata: {
        plan: {
          planId: 'work',
          title: '检查代码',
          revision: 3,
          steps: [
            { text: '分析代码', status: 'completed' },
            { text: '补充验证', status: 'in_progress' },
          ],
        },
      },
    }),
  ]);
  const markup = await expandedHistory(facts);
  expect(markup.match(/aria-label="计划事件"/g)).toHaveLength(2);
  expect(markup.match(/>(?:已创建计划|计划已完成) · /g)).toHaveLength(1);
  expect(markup.match(/>已调整计划 · /g)).toHaveLength(1);
});

it('当前计划入口展示完整步骤，正文计划行只保留一行摘要', () => {
  const steps = Array.from({ length: 8 }, (_, index) => ({
    text: `原始步骤 ${index + 1}：核对实现，不补造阶段说明`,
    status:
      index < 5
        ? ('completed' as const)
        : index === 5
          ? ('in_progress' as const)
          : ('pending' as const),
  }));
  const facts = events([
    ...planFacts(steps),
    call('read', { path: '/src/a.ts' }),
    done('read', { output: 'source' }),
  ]);
  const dock = renderToStaticMarkup(createElement(CurrentPlan, { events: facts, turnId: 't' }));
  expect(dock).toContain('原始步骤 6：核对实现，不补造阶段说明');
  expect(dock.match(/<li data-status="running"/g)).toHaveLength(1);
  expect(dock.match(/<li /g)).toHaveLength(8);
  expect(dock).toContain('进行中：');
  expect(dock).toContain('data-slot="scroll-area-viewport"');
  expect(dock).toContain('当前计划');
  expect(dock).toContain('模型声明');
  expect(dock).toContain('5/8');
  const transcript = renderCompact(facts, true);
  expect(transcript).not.toContain('aria-label="计划事件"');
  expect(transcript).toContain('原始步骤 6');
});

it('模型沉默时运行行只给当前状态，计划切换不再切出第二个折叠', async () => {
  const facts = events([
    ...planFacts([{ text: '核对现状', status: 'in_progress' }]),
    call('read', { path: '/src/a.ts' }),
    done('read', { output: 'source' }),
    call('read-again', { path: '/src/b.ts' }),
    done('read-again', { output: 'source' }),
    call('plan-update', { action: 'update', planId: 'work', expectedRevision: 1 }),
    done('plan-update', {
      metadata: {
        plan: {
          planId: 'work',
          revision: 2,
          title: '检查代码',
          steps: [
            { text: '核对现状', status: 'completed' },
            { text: '调整展示', status: 'in_progress' },
          ],
        },
      },
    }),
  ]);
  const running = renderCompact(facts, true);
  expect(running.match(/ui-trace activity-live"/g)).toHaveLength(1);
  // 新阶段还没有操作，也没有在途调用：只显示当前状态，不补造操作数或步骤名折叠。
  expect(running).toContain('正在处理任务');
  expect(running).not.toContain('调整展示 ·');
  expect(running).not.toContain('查看此前过程');
  expect(running).not.toContain('项操作');
  expect(running).not.toContain('execution-stage-footer');
  // 两次读取与计划调整都收在这一行里，展开后仍可阅读。
  const opened = await expandedHistory(facts);
  expect(opened.match(/读取文件/g)).toHaveLength(2);
  expect(opened).toContain('已调整计划');
});

it('模型多次发言在当前目标下默认可见，正文保持原序且不切分工具组', async () => {
  const facts = events([
    ...planFacts([{ text: '核对现状', status: 'in_progress' }]),
    ...infer('p1', '先看结构。'),
    call('read'),
    done('read', { output: 'a' }),
    ...infer('p2', '发现重复渲染。'),
    call('read-again'),
    done('read-again', { output: 'b' }),
    ...infer('p3', '继续定位入口。'),
    call('read-more'),
    done('read-more', { output: 'c' }),
  ]);
  const html = renderCompact(facts, true);
  expect(html.match(/ui-trace activity-live"/g)).toHaveLength(1);
  // 标题继续表达状态，说明在标题下方默认可读。
  expect(html).toContain('继续定位入口。');
  expect(html).toContain('先看结构。');
  expect(html).toContain('发现重复渲染。');
  expect(html).not.toContain('查看此前过程');
  const opened = await expandedHistory(facts);
  expect(opened.indexOf('先看结构。')).toBeLessThan(opened.indexOf('发现重复渲染。'));
  expect(opened.indexOf('发现重复渲染。')).toBeLessThan(opened.indexOf('继续定位入口。'));
});

it('结束后过程归档进横向摘要，普通计划更新不切分活动，显式 Activity 切换保留边界', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: false,
          events: events([
            {
              type: 'effect.created',
              data: {
                effectId: 'act-1',
                effectType: 'CALL',
                effect: {
                  type: 'CALL',
                  target: {
                    providerId: 'files',
                    capabilityId: 'activity_update',
                    contractId: 'tool',
                    revision: '1',
                  },
                  input: { name: '定位问题', status: '核对现状' },
                },
              },
            },
            done('act-1', {
              metadata: {
                activity: {
                  activityId: 'act-1',
                  name: '定位问题',
                  status: '核对现状',
                  revision: 1,
                  isNew: true,
                },
              },
            }),
            ...planFacts([{ text: '核对现状', status: 'in_progress' }]),
            call('read'),
            done('read', { output: 'a' }),
            ...infer('p1', '发现重复渲染。'),
            call('plan-update', { action: 'update', planId: 'work', expectedRevision: 1 }),
            done('plan-update', {
              metadata: {
                plan: {
                  planId: 'work',
                  revision: 2,
                  title: '检查代码',
                  steps: [
                    { text: '核对现状', status: 'completed' },
                    { text: '验证结果', status: 'in_progress' },
                  ],
                },
              },
            }),
            {
              type: 'effect.created',
              data: {
                effectId: 'act-2',
                effectType: 'CALL',
                effect: {
                  type: 'CALL',
                  target: {
                    providerId: 'files',
                    capabilityId: 'activity_update',
                    contractId: 'tool',
                    revision: '1',
                  },
                  input: { name: '验证结果', status: '运行测试' },
                },
              },
            },
            done('act-2', {
              metadata: {
                activity: {
                  activityId: 'act-2',
                  name: '验证结果',
                  status: '运行测试',
                  revision: 1,
                  isNew: true,
                },
              },
            }),
            ...infer('p2', '开始验证。'),
            call('read-again'),
            done('read-again', { output: 'b' }),
            call('ask', {}, 'human'),
            suspended,
            { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
            done('ask', { approved: true, response: '继续' }),
            call('read-more'),
            done('read-more', { output: 'c' }),
            callTool('act-return', 'activity_update', {
              activityId: 'act-1',
              name: '定位问题',
              status: '补修发现的问题',
            }),
            done('act-return', {
              metadata: {
                activity: {
                  activityId: 'act-1',
                  name: '定位问题',
                  status: '补修发现的问题',
                  revision: 2,
                  isNew: false,
                },
              },
            }),
            ...infer('repair', '补修验证中发现的问题。'),
            call('read-repair'),
            done('read-repair', { output: 'd' }),
            { type: 'turn.completed', data: { summary: '完成', completedAt: 3 } },
          ]),
        }),
      ),
    );
    const recordsBtn = host.querySelector<HTMLButtonElement>('.turn-outcome-work')!;
    // 四次读取计入操作；计划、询问和阶段声明各自另有入口。次数不写在按钮上。
    expect(recordsBtn.textContent).not.toContain('项操作');
    expect(recordsBtn.getAttribute('aria-label')).toContain('4 项操作');
    const planChip = [...host.querySelectorAll<HTMLButtonElement>('.turn-outcome-chip')].find(
      (button) => button.textContent?.includes('计划') && button.textContent?.includes('/'),
    );
    expect(planChip?.textContent).not.toContain('检查代码');
    await act(async () => recordsBtn.click());
    const drawer = host.querySelector('.turn-outcome-drawer')!;
    const html = drawer.innerHTML;
    const headings = [...drawer.querySelectorAll('.activity-stage-title')];
    expect(headings.map((heading) => heading.textContent)).toEqual([
      '定位问题',
      '验证结果',
      '定位问题',
    ]);
    expect(html).toContain('发现重复渲染。');
    expect(html).toContain('开始验证。');
    expect(html).toContain('补修验证中发现的问题。');
    expect(html.indexOf('发现重复渲染。')).toBeLessThan(html.indexOf('开始验证。'));
    expect(html.indexOf('开始验证。')).toBeLessThan(html.indexOf('补修验证中发现的问题。'));
    expect(html).not.toContain('计划 ·');
    expect(html).toContain('查看文件');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('工具调用失败不把已结束轮次标成部分完成', () => {
  const markup = renderCompact(
    events([
      ...planFacts([{ text: '写入页面', status: 'completed' }]),
      callTool('write', 'edit', { path: '简历App/index.html' }),
      {
        type: 'effect.failed',
        data: {
          effectId: 'write',
          effectType: 'CALL',
          error: { message: '写入失败' },
          finishedAt: 2,
        },
      },
      ...infer('final', '页面已说明'),
      { type: 'turn.completed', data: { summary: '页面已说明', completedAt: 3 } },
    ]),
  );
  expect(markup).not.toContain('turn-outcome-status');
  expect(markup).toContain('已完成');
  expect(markup).not.toContain('部分完成');
  expect(markup).toContain('1/1');
});

it('阶段声明失败不在摘要标状态，已成功的业务操作仍计入操作数', () => {
  const facts = events([
    callTool('activity', 'activity_update', { name: '核对', status: '开始核对' }),
    {
      type: 'effect.failed',
      data: {
        effectId: 'activity',
        effectType: 'CALL',
        error: { message: 'Activity update failed.' },
      },
    },
    call('read'),
    done('read', { output: 'source' }),
    ...infer('final', '核对完毕'),
    { type: 'turn.completed', data: { completedAt: 10 } },
  ]);
  const markup = renderCompact(facts, false);
  expect(markup).not.toContain('turn-outcome-status');
  expect(markup).toContain('1 项操作');
  expect(markup).not.toContain('部分完成');
});

it('运行中首次 Activity 声明接管默认活动，同目标更新不拆分，切换目标才固化旧活动并开启新活动', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: true,
          events: events([
            call('read-before'),
            done('read-before', { output: 'init' }),
            {
              type: 'effect.created',
              data: {
                effectId: 'act-1',
                effectType: 'CALL',
                effect: {
                  type: 'CALL',
                  target: {
                    providerId: 'files',
                    capabilityId: 'activity_update',
                    contractId: 'tool',
                    revision: '1',
                  },
                  input: { name: '实现订单系统', status: '检查项目环境' },
                },
              },
            },
            done('act-1', {
              metadata: {
                activity: {
                  activityId: 'act-1',
                  name: '实现订单系统',
                  status: '检查项目环境',
                  revision: 1,
                  isNew: true,
                },
              },
            }),
            {
              type: 'effect.created',
              data: {
                effectId: 'act-1-upd',
                effectType: 'CALL',
                effect: {
                  type: 'CALL',
                  target: {
                    providerId: 'files',
                    capabilityId: 'activity_update',
                    contractId: 'tool',
                    revision: '1',
                  },
                  input: { name: '实现订单系统', status: '编写领域模型', summary: '已完成骨架' },
                },
              },
            },
            done('act-1-upd', {
              metadata: {
                activity: {
                  activityId: 'act-1',
                  name: '实现订单系统',
                  status: '编写领域模型',
                  summary: '已完成骨架',
                  revision: 2,
                  isNew: false,
                },
              },
            }),
            {
              type: 'effect.created',
              data: {
                effectId: 'act-2',
                effectType: 'CALL',
                effect: {
                  type: 'CALL',
                  target: {
                    providerId: 'files',
                    capabilityId: 'activity_update',
                    contractId: 'tool',
                    revision: '1',
                  },
                  input: { name: '验证订单系统', status: '运行编译与测试' },
                },
              },
            },
            done('act-2', {
              metadata: {
                activity: {
                  activityId: 'act-2',
                  name: '验证订单系统',
                  status: '运行编译与测试',
                  revision: 1,
                  isNew: true,
                },
              },
            }),
            call('read-after'),
          ]),
        }),
      ),
    );
    const lines = Array.from(host.querySelectorAll('.activity-live .ui-trace-title')).map(
      (node) => node.textContent,
    );
    expect(lines.map((line) => (line?.startsWith('工作中') ? '工作中' : line))).toEqual([
      '实现订单系统',
      '工作中',
      '等待执行 · 读取文件',
    ]);
    expect(host.textContent).not.toContain('activity_update');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('手动收起当前计划后，提交新的阶段进度也保留折叠选择', async () => {
  const initial = planFacts([
    { text: '核对资料', status: 'in_progress' },
    { text: '整理结果', status: 'pending' },
  ]);
  const revised = [
    ...initial,
    call('plan-update', { action: 'update', planId: 'work', expectedRevision: 1 }),
    done('plan-update', {
      metadata: {
        plan: {
          planId: 'work',
          revision: 2,
          title: '检查代码',
          steps: [
            { text: '核对资料', status: 'completed' },
            { text: '整理结果', status: 'in_progress' },
          ],
        },
      },
    }),
  ];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(createElement(CurrentPlan, { events: events(initial), turnId: 't' })),
    );
    const trigger = host.querySelector<HTMLButtonElement>('.current-plan-dock button')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await act(async () => trigger.click());

    await act(async () =>
      root.render(createElement(CurrentPlan, { events: events(revised), turnId: 't' })),
    );
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.querySelector('.ui-plan-preview')?.textContent).toBe('整理结果');
    expect(trigger.querySelector('.ui-plan-count')?.textContent).toBe('1/2');

    await act(async () => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('li[data-status="running"]')?.textContent).toBe('进行中：整理结果');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('展开阶段时长命令独立省略，操作名和失败状态保留完整宽度', async () => {
  const command = `printf '%s' ${'long-argument '.repeat(20).trimEnd()}`;
  const markup = await expandedHistory(
    events([
      callTool('sh', 'shell', { command, cwd: '/repo' }),
      {
        type: 'effect.failed',
        data: {
          effectId: 'sh',
          effectType: 'CALL',
          error: { message: '未完成' },
          finishedAt: 2,
        },
      },
    ]),
  );
  const styles = document.createElement('style');
  styles.textContent = [
    'packages/ui/src/ai/trace.css',
    'apps/desktop/renderer/src/ui/workspace/workspace-interactions.css',
  ]
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');
  const host = document.createElement('div');
  host.innerHTML = markup;
  document.head.append(styles);
  document.body.append(host);
  try {
    const stage = host.querySelector('.activity-live')!;
    const title = stage.querySelector('.ui-tool-line > .ui-trace-title')!;
    const summary = stage.querySelector('.ui-tool-line > [title]')!;
    const status = stage.querySelector('.ui-tool-line > [data-tone="error"]')!;
    expect(title.textContent).toBe('执行命令');
    expect(summary.textContent).toBe(command);
    expect(summary.getAttribute('title')).toBe(command);
    expect(status.textContent).toBe('执行失败');
    expect(getComputedStyle(title).flexShrink).toBe('0');
    expect(getComputedStyle(summary).flexShrink).toBe('1');
    expect(getComputedStyle(summary).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(status).flexShrink).toBe('0');
    const stageTitle = stage.querySelector('button[aria-expanded="true"] .ui-trace-title')!;
    expect(getComputedStyle(stageTitle).flexShrink).toBe('1');
  } finally {
    host.remove();
    styles.remove();
  }
});

it('折叠不改变工具活动顺序，失败调用在原位置可见', async () => {
  const markup = await expandedHistory(
    events([
      call('a', { path: '/src/a.txt' }),
      done('a', { output: 'a' }),
      call('b', { path: '/src/b.txt' }),
      {
        type: 'effect.failed',
        data: { effectId: 'b', effectType: 'CALL', error: { message: 'denied' } },
      },
      call('c', { path: '/src/c.txt' }),
      done('c', { output: 'c' }),
    ]),
  );
  expect(markup.indexOf('a.txt')).toBeLessThan(markup.indexOf('执行失败'));
  expect(markup.indexOf('执行失败')).toBeLessThan(markup.indexOf('c.txt'));
});

it('没有公开反馈时只显示中性工具组，不生成阶段标题', () => {
  const markup = renderCompact(
    events([call('read', { path: '/src/a.ts' }), done('read', { output: 'source' })]),
  );
  expect(markup).not.toContain('class="progress-paragraph"');
  expect(markup).not.toContain('has-prose');
  expect(markup).toContain('已检查 1 项');
  expect(markup).not.toContain('工具活动 · 1 次调用');
  expect(markup).not.toContain('正在分析');
  expect(markup).not.toContain('正在修复');
});

it('调用短行展示操作与目标，异常或活动分组保留真实次数', async () => {
  const markup = await expandedHistory(
    events([
      callTool('edit', 'edit', { path: '/src/a.ts' }),
      {
        type: 'effect.completed',
        data: {
          effectId: 'edit',
          effectType: 'CALL',
          durationMs: 640,
          finishedAt: 2,
          result: { value: { metadata: { fileChange: { path: '/src/a.ts', after: 'next' } } } },
        },
      },
      call('read', { path: '/src/a.ts' }),
      done('read', { output: 'next' }),
    ]),
  );
  expect(markup).toContain('编辑文件');
  expect(markup).toContain('<diffs-container');
  expect(markup).toContain('/src/a.ts');
  expect(markup).not.toContain('已完成');
});

it('原始推理默认不进入主对话', () => {
  const markup = renderCompact(
    events([
      ...infer('private', ''),
      {
        type: 'effect.completed',
        data: {
          effectId: 'private',
          effectType: 'INFER',
          result: { content: '', reasoning: '内部推理原文' },
          finishedAt: 2,
        },
      },
      call('read', { path: '/src/a.ts' }),
      done('read', { output: 'source' }),
    ]),
  );
  expect(markup).not.toContain('内部推理原文');
  expect(markup).not.toContain('inference-activity-row');
  expect(markup).not.toContain('progress-paragraph');
});

it('Agent 头部在执行之前出现且最终答复不重复头部', () => {
  const html = render(
    events([
      ...infer('analysis', '检查中'),
      call('read'),
      done('read', { output: 'ok' }),
      { type: 'turn.completed', data: { summary: '完成检查', completedAt: 3 } },
    ]),
  );
  expect(html.match(/<strong>Archer<\/strong>/g)).toHaveLength(1);
  expect(html.indexOf('<strong>Archer</strong>')).toBeLessThan(html.indexOf('读取文件'));
});

it('简版完成态统一归档交互与操作摘要，终态只有一个摘要栏', () => {
  const html = renderCompact(
    events([
      call('read'),
      done('read', { output: 'ok' }),
      call('ask', {}, 'human'),
      suspended,
      { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
      done('ask', { approved: true, response: '继续' }),
      call('read-again'),
      done('read-again', { output: 'ok' }),
      { type: 'turn.completed', data: { summary: '完成', completedAt: 3 } },
    ]),
  );
  expect(html).not.toContain('本轮执行摘要');
  expect(html.match(/class="turn-outcome-bar"/g)).toHaveLength(1);
  expect(html).toContain('1 次交互');
  expect(html).toContain('2 项操作');
});

it('简版累计摘要不替代人工交互前后的公开活动', async () => {
  const facts = events([
    ...infer('before', '先检查资源读取'),
    call('ask', {}, 'human'),
    suspended,
    { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
    done('ask', { approved: true, response: '继续' }),
    ...infer('after', '继续验证同名冲突'),
    call('read'),
    done('read', { output: 'ok' }),
  ]);
  const html = renderCompact(facts);
  expect(html.match(/ui-trace activity-live"/g)).toHaveLength(1);
  expect(html).not.toContain('继续验证同名冲突');
  expect(html).not.toContain('先检查资源读取');
  expect(html).not.toContain('查看此前过程');
  // 回答后的记录回到运行行内原位：不再把一行切成「历史 / 已回答 / 当前」三段。
  const opened = await expandedHistory(facts);
  expect(opened.match(/已回答/g)).toHaveLength(1);
  expect(opened.indexOf('先检查资源读取')).toBeLessThan(opened.indexOf('已回答'));
  expect(opened.indexOf('已回答')).toBeLessThan(opened.lastIndexOf('继续验证同名冲突'));
});

it('非当前片段的公开反馈随过程收起，正文不再切分连续工具', async () => {
  const facts = events([
    ...infer('first', '先核对资源读取。'),
    call('one'),
    done('one', { output: 'ok' }),
    call('two'),
    done('two', { output: 'ok' }),
    ...infer('next', '已定位问题，继续检查。'),
    call('three'),
    done('three', { output: 'ok' }),
  ]);
  const html = renderCompact(facts);
  expect(html).not.toContain('已定位问题，继续检查。');
  expect(html).not.toContain('先核对资源读取。');
  expect(html).not.toContain('查看此前过程');
  expect(html).not.toContain('progress-paragraph');
  const opened = await expandedHistory(facts);
  expect(opened.match(/class="progress-paragraph"/g)).toHaveLength(2);
  // 普通正文不构成执行边界，三次调用在同一组中保持原序。
  expect(opened.match(/aria-label="工具活动"/g)).toHaveLength(1);
  const view = document.createElement('div');
  view.innerHTML = opened;
  const feedback = view.querySelectorAll('.progress-paragraph');
  expect(feedback).toHaveLength(2);
  for (const paragraph of feedback) {
    expect(paragraph.closest('.conversation-tool-scroll')).toBeNull();
  }
  const tools = view.querySelector('.conversation-tool-scroll')!;
  expect(tools.textContent?.match(/读取文件/g)).toHaveLength(3);
});

const inferOpen = (effectId: string) => [
  {
    type: 'effect.created',
    data: {
      effectId,
      createdAt: 1,
      effect: {
        type: 'INFER',
        target: { ...target, contractId: 'archer.inference@1' },
        messages: [],
        promptPrefixCount: 0,
      },
    },
  },
  { type: 'effect.started', data: { effectId, effectType: 'INFER', startedAt: 1, attempt: 1 } },
];
const frame = (
  effectId: string,
  content: string,
  phase: 'generating' | 'settled' | 'interrupted',
  agentId = 'a',
) =>
  ({
    agentId,
    turnId: 't',
    effectId,
    phase,
    content,
  }) as never;
const renderStreaming = (
  facts: TimelineEvent[],
  progress: Record<string, unknown>,
  active = true,
) =>
  renderToStaticMarkup(
    createElement(EventTimeline, {
      events: facts,
      active,
      compact: true,
      progress: progress as never,
      onInspectActivity: () => {},
    }),
  );

it('运行中开头还没有说明时不单独显示工具波', () => {
  const markup = renderStreaming(
    events([
      callTool('edit', 'edit', { path: '/src/a.ts' }),
      done('edit', { output: 'ok' }),
      callTool('sh', 'shell', { command: 'pnpm test' }),
      done('sh', { output: 'ok' }),
      ...inferOpen('live'),
    ]),
    {
      live: {
        agentId: 'a',
        turnId: 't',
        effectId: 'live',
        phase: 'generating',
        content: '',
        reasoning: '先看边界',
      },
    },
  );
  expect(markup).toContain('正在思考…');
  expect(markup).toContain('工作中');
  expect(markup).not.toContain('activity-wave');
  expect(markup).not.toContain('修改文件');
  expect(markup).not.toContain('执行命令');
  const document = new DOMParser().parseFromString(markup, 'text/html');
  expect(document.querySelector('.activity-phase .activity-live-elapsed')).toBeNull();
  const elapsed = document.querySelector('.activity-elapsed');
  const phase = document.querySelector('.activity-phase');
  expect(elapsed).not.toBeNull();
  expect(elapsed!.compareDocumentPosition(phase!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('上一步已结束、下一步还没开始时，工作中仍留在这一轮上', () => {
  const markup = renderStreaming(
    events([
      { type: 'turn.created', data: { createdAt: 1_000 } },
      callTool('edit', 'edit', { path: '/src/a.ts' }),
      done('edit', { output: 'ok' }),
    ]),
    {},
  );
  const document = new DOMParser().parseFromString(markup, 'text/html');
  expect(document.querySelector('.activity-elapsed')?.textContent).toContain('工作中');
  expect(markup).toContain('正在处理任务');
});

it('点开工作中才看到开头尚未说明的工具，没有工具时只说明还没有', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const withTools = events([
    callTool('edit', 'edit', { path: '/src/a.ts' }),
    done('edit', { output: 'ok' }),
    callTool('sh', 'shell', { command: 'pnpm test' }),
    done('sh', { output: 'ok' }),
    ...inferOpen('live'),
  ]);
  const thinking = {
    live: {
      agentId: 'a',
      turnId: 't',
      effectId: 'live',
      phase: 'generating',
      content: '',
      reasoning: '先看边界',
    },
  } as never;
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: withTools,
          active: true,
          compact: true,
          progress: thinking,
        }),
      ),
    );
    expect(host.textContent).not.toContain('修改文件');
    const trigger = host.querySelector<HTMLButtonElement>('.activity-elapsed-trigger')!;
    await act(async () => trigger.click());
    expect(host.textContent).toContain('修改文件');
    expect(host.textContent).toContain('执行命令');
    expect(host.querySelector('.activity-phase')?.textContent).toBe('正在思考…');
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: events(inferOpen('live')),
          active: true,
          compact: true,
          progress: {},
        }),
      ),
    );
    const emptyTrigger = host.querySelector<HTMLButtonElement>('.activity-elapsed-trigger')!;
    if (emptyTrigger.getAttribute('aria-expanded') !== 'true') {
      await act(async () => emptyTrigger.click());
    }
    expect(host.textContent).toContain('当前没有任何记录');
    expect(host.querySelector('.activity-phase .activity-live-elapsed')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each(['effect.failed', 'effect.cancelled'])(
  '首次正文前的 %s 调用收进工作中，展开后仍保留需关注提示',
  async (type) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(EventTimeline, {
            events: events([
              callTool('sh', 'shell', { command: 'pnpm test' }),
              {
                type,
                data: {
                  effectId: 'sh',
                  effectType: 'CALL',
                  error: { message: '失败' },
                  reason: '需要核实',
                  finishedAt: 2,
                },
              },
              ...inferOpen('live'),
            ]),
            active: true,
            compact: true,
            progress: {},
          }),
        ),
      );
      expect(host.querySelector('.activity-wave')).toBeNull();
      const trigger = host.querySelector<HTMLButtonElement>('.activity-elapsed-trigger')!;
      await act(async () => trigger.click());
      const work = host.querySelector('.activity-elapsed')!;
      expect(work.querySelector('.activity-wave-trigger')?.textContent).toContain('执行命令');
      expect(work.textContent).toContain('命令失败');
      expect(host.querySelectorAll('.activity-wave')).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);

it('运行中的两段说明中间夹着折叠的工具', () => {
  const markup = renderStreaming(
    events([
      ...infer('first', '先看三份 PPT。'),
      call('read'),
      done('read', { output: 'ok' }),
      ...infer('second', '隔离标记导致打不开。'),
      ...inferOpen('live'),
    ]),
    {},
  );
  const document = new DOMParser().parseFromString(markup, 'text/html');
  const live = document.querySelector('.activity-live')!;
  const prose = [...live.querySelectorAll('.activity-public-feedback')].map(
    (node) => node.textContent,
  );
  expect(prose[0]).toContain('先看三份 PPT。');
  expect(prose[1]).toContain('隔离标记导致打不开。');
  expect(live.querySelector('.activity-wave-trigger')?.textContent).toContain('查看文件');
  expect(live.querySelector('.activity-elapsed button')).toBeNull();
  expect(markup).not.toContain('工具已经跟在说明后面');
  expect(markup.indexOf('先看三份 PPT。')).toBeLessThan(markup.indexOf('activity-wave'));
  expect(markup.indexOf('activity-wave')).toBeLessThan(markup.indexOf('隔离标记导致打不开。'));
  expect(markup.indexOf('隔离标记导致打不开。')).toBeLessThan(markup.indexOf('等待模型响应'));
  expect(live.querySelector('.activity-operations-entry')).toBeNull();
});

it('流式正文先展示，阶段状态跟在说明下方', () => {
  const waiting = renderStreaming(events(inferOpen('live')), {});
  expect(waiting).toContain('等待模型响应…');
  expect(waiting).not.toContain('ui-spinner');
  const streaming = renderStreaming(events(inferOpen('live')), {
    live: frame('live', '正在核对读写的边界', 'generating'),
  });
  // 正文不替换阶段文案，临时内容不能冒充已提交事实；阶段跟在已展示说明后面。
  expect(streaming).toContain('正在核对读写的边界');
  expect(streaming).toContain('正在生成回复');
  expect(streaming.indexOf('正在核对读写的边界')).toBeLessThan(streaming.indexOf('正在生成回复'));
  expect(streaming).toContain('未提交');
  const interrupted = renderStreaming(events(inferOpen('live')), {
    live: frame('live', '中断前的预览', 'interrupted'),
  });
  expect(interrupted).toContain('推理已中断，等待确认');
  expect(interrupted).toContain('中断前的预览');
});

it('累计正文增长不改变运行行标题，内容在标题下更新', () => {
  const facts = events(inferOpen('live'));
  for (const text of ['看得懂', '看得懂，我重新输出', '看得懂，我重新输出这张图的内容']) {
    const markup = renderStreaming(facts, { live: frame('live', text, 'generating') });
    expect(markup).toContain(text);
    expect(markup).toContain('正在生成回复');
  }
});

it('提交后临时预览原位替换为正式答复，不出现双份正文', () => {
  const progress = { live: frame('live', '正在核对读写的边界', 'generating') };
  const committed = renderStreaming(
    events([
      ...inferOpen('live'),
      {
        type: 'effect.completed',
        data: {
          effectId: 'live',
          effectType: 'INFER',
          result: { content: '正在核对读写的边界' },
          finishedAt: 2,
        },
      },
      { type: 'turn.completed', data: { summary: '正在核对读写的边界', completedAt: 3 } },
    ]),
    progress,
    false,
  );
  expect(committed.match(/正在核对读写的边界/g)).toHaveLength(1);
  expect(committed).not.toContain('未提交');
  expect(committed).toContain('class="archer-assistant-answer"');
});

it('离开会话后临时流被丢弃，另一个 Agent 的预览不受影响', () => {
  useProgress.getState().update(frame('a-live', '甲的预览', 'generating'));
  useProgress.getState().update(frame('b-live', '乙的预览', 'generating', 'b'));
  useProgress.getState().release('a');
  expect(useProgress.getState().frames['a']).toBeUndefined();
  expect(Object.keys(useProgress.getState().frames['b'] ?? {})).toEqual(['b-live']);
});

function callTool(effectId: string, capabilityId: string, input: unknown = {}) {
  return {
    type: 'effect.created',
    data: {
      effectId,
      createdAt: 1,
      effect: { type: 'CALL', target: { ...target, capabilityId }, input },
    },
  };
}

it('展开过程明细保留原生 Trace 行与调用目标', async () => {
  const markup = await expandedHistory(
    events([
      callTool('r', 'read', { path: '/src/a.ts' }),
      done('r', { output: 'a' }),
      callTool('w', 'edit', { path: '/src/b.ts' }),
      done('w', { output: 'b' }),
      callTool('x', 'bash', { command: 'pnpm test' }),
      done('x', { output: 'ok' }),
    ]),
  );
  expect(markup).toContain('读取文件');
  expect(markup).toContain('/src/a.ts');
  expect(markup).toContain('编辑文件');
  expect(markup).toContain('/src/b.ts');
  expect(markup).toContain('pnpm test');
});

it('停止前确认的文件位于正文和操作之间，点击文件定位本轮审阅', async () => {
  const path = '/src/a.ts';
  const inspect = vi.fn();
  const facts = events([
    call('edit', { path }),
    done('edit', { metadata: { fileChange: { path, before: 'old', after: 'new' } } }),
    { type: 'turn.cancelled', data: { reason: 'user', completedAt: 3 } },
  ]);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: facts,
          active: false,
          compact: true,
          onInspectChanges: inspect,
        }),
      ),
    );
    const notice = host.querySelector('.turn-outcome-notice')!;
    const children = Array.from(notice.children).map((element) => element.className);
    expect(children).toEqual([
      'turn-outcome-reason is-stopped',
      'file-changes',
      'turn-outcome-actions',
    ]);
    const row = notice.querySelector<HTMLButtonElement>('button.file-changes-row')!;
    await act(async () => row.click());
    expect(inspect).toHaveBeenCalledWith('t', path);
  } finally {
    await act(async () => root.unmount());
  }
});

it('失败与停止使用统一终态摘要与正文层级，不再生成输入框式错误卡片', () => {
  const failed = renderCompact(
    events([
      ...infer('i', '准备执行。'),
      { type: 'turn.failed', data: { error: { message: 'provider down' }, completedAt: 3 } },
    ]),
  );
  expect(failed).not.toContain('turn-outcome-status');
  expect(failed).not.toContain('执行失败');
  expect(failed).toContain('provider down');
  const cancelled = renderCompact(
    events([
      ...infer('i', '准备执行。'),
      { type: 'turn.cancelled', data: { reason: 'user', completedAt: 3 } },
    ]),
  );
  expect(cancelled).not.toContain('archer-execution-notice');
  expect(cancelled).not.toContain('turn-outcome-status');
  expect(cancelled).toContain('任务已停止。');
});

it('失败正文先保留最后一句进展，再给带状态图标的失败说明', () => {
  const html = renderCompact(
    events([
      ...infer('i', '准备执行。'),
      { type: 'turn.failed', data: { error: { message: 'provider down' }, completedAt: 3 } },
    ]),
  );
  // 阅读顺序与发生顺序一致：模型最后的公开进展在前，失败说明在后。
  expect(html.indexOf('准备执行。')).toBeLessThan(html.indexOf('provider down'));
  expect(html).toContain('turn-outcome-reason is-failed');
  const notice = html.slice(html.indexOf('turn-outcome-notice'));
  expect(notice.slice(0, notice.indexOf('provider down'))).toContain('<svg');
});

it('同一绘制批次保留不同推理的最新快照，并只通知一次订阅者', () => {
  let notifications = 0;
  const unsubscribe = useProgress.subscribe(() => {
    notifications++;
  });
  try {
    useProgress
      .getState()
      .update(
        frame('batch-old', '上一段收束', 'settled', 'batch-agent'),
        frame('batch-current', '下一段正文', 'generating', 'batch-agent'),
      );
    expect(notifications).toBe(1);
    expect(useProgress.getState().frames['batch-agent']?.['batch-old']?.phase).toBe('settled');
    expect(useProgress.getState().frames['batch-agent']?.['batch-current']?.content).toBe(
      '下一段正文',
    );
  } finally {
    unsubscribe();
    useProgress.getState().release('batch-agent');
  }
});

it('传入 agentId 时叶节点只读取对应 agentId 与 effectId 的快照边界', () => {
  const facts = events(inferOpen('leaf-live'));
  try {
    useProgress
      .getState()
      .update(
        frame('leaf-live', '叶节点订阅正文', 'generating', 'leaf-agent'),
        frame('other-live', '其他会话正文', 'generating', 'other-agent'),
      );
    expect(useProgress.getState().frames['leaf-agent']?.['leaf-live']?.content).toBe(
      '叶节点订阅正文',
    );
    expect(useProgress.getState().frames['leaf-agent']?.['other-live']).toBeUndefined();
    const html = renderToStaticMarkup(
      createElement(EventTimeline, {
        events: facts,
        active: true,
        compact: true,
        agentId: 'leaf-agent',
        onInspectActivity: () => {},
      }),
    );
    expect(html).toContain('waiting'.includes('w') ? '等待模型响应…' : '');
  } finally {
    useProgress.getState().release('leaf-agent');
    useProgress.getState().release('other-agent');
  }
});

it.each(['turn.failed', 'turn.cancelled', 'turn.completed'])(
  '终态 %s 停止计划动画但不补造完成进度',
  (type) => {
    const facts = events([
      call('plan'),
      done('plan', {
        metadata: {
          plan: {
            planId: 'review',
            title: '检查',
            revision: 1,
            steps: [{ text: '核对结果', status: 'in_progress' }],
          },
        },
      }),
      {
        type,
        data: {
          error: { message: '余额不足' },
          reason: 'aborted',
          completedAt: 3,
          failedAt: 3,
          cancelledAt: 3,
        },
      },
    ]);
    const markup = render(facts);
    expect(markup).toContain('0/1');
    expect(markup).toContain('模型声明');
    expect(markup).toContain('data-status="stopped"');
    expect(markup).not.toContain('aria-label="进行中"');
  },
);

it('等待提示跟随当前署名，真实思考流与正文分别替换等待反馈', async () => {
  const { JSDOM } = await import('jsdom');
  const facts = events(inferOpen('live'));
  const waiting = renderStreaming(facts, {});
  const document = new JSDOM(waiting).window.document;
  const status = document.querySelector('.workspace-turn-group .activity-live');
  expect(status?.textContent).toContain('等待模型响应…');
  expect(status?.querySelector('.ui-spinner')).toBeNull();
  expect(
    status?.querySelector('.activity-phase .ui-trace-line[data-status="running"]'),
  ).not.toBeNull();
  expect(document.querySelectorAll('.activity-live')).toHaveLength(1);
  expect(waiting).not.toContain('execution-stage-footer');
  const reasoning = renderStreaming(facts, {
    live: {
      agentId: 'a',
      turnId: 't',
      effectId: 'live',
      phase: 'generating',
      content: '',
      reasoning: '明确收到的思考分块',
    },
  });
  expect(reasoning).toContain('正在思考…');
  expect(reasoning).not.toContain('等待模型响应…');
  expect(reasoning).not.toContain('ui-spinner');
  const reasoningDoc = new JSDOM(reasoning).window.document;
  const phaseTitle = reasoningDoc.querySelector('.activity-phase .ui-trace-title');
  expect(phaseTitle?.textContent).toBe('正在思考…');
  expect(phaseTitle?.closest('.ui-trace-line')?.getAttribute('data-status')).toBe('running');
  const streaming = renderStreaming(facts, { live: frame('live', '回复正在生成', 'generating') });
  expect(streaming).toContain('正在生成回复');
  expect(streaming).toContain('回复正在生成');
  expect(streaming).not.toContain('execution-stage-footer');
  const interrupted = renderStreaming(facts, { live: frame('live', '', 'interrupted') });
  expect(interrupted).toContain('推理已中断，等待确认');
  expect(interrupted).not.toContain('activity-phase');
});

it('运行中说明、工具和状态按发生顺序排列', () => {
  const markup = renderStreaming(
    events([
      callTool('act', 'activity_update', { name: '制作个人简历', status: '制作个人简历' }),
      done('act', {
        metadata: {
          activity: {
            activityId: 'a1',
            name: '制作个人简历',
            status: '制作个人简历',
            revision: 1,
            isNew: true,
          },
        },
      }),
      ...infer('note', '先建立三页结构。'),
      callTool('bad', 'shell', { command: 'fail' }),
      {
        type: 'effect.failed',
        data: {
          effectId: 'bad',
          effectType: 'CALL',
          error: { message: '失败' },
          finishedAt: 2,
        },
      },
      ...planFacts([{ text: '搭骨架', status: 'pending' }]),
      ...inferOpen('live'),
    ]),
    {},
  );
  const document = new DOMParser().parseFromString(markup, 'text/html');
  const live = document.querySelector('.activity-live')!;
  const wave = live.querySelector('.activity-wave-trigger');
  expect(live.textContent).toContain('工作中');
  expect(live.querySelector('.activity-elapsed button')).toBeNull();
  expect(live.textContent).not.toContain('工具已经跟在说明后面');
  expect(wave).not.toBeNull();
  expect(wave?.textContent).toContain('1 次命令失败');
  expect(live.querySelector('.ui-spinner')).toBeNull();
  const phase = live.querySelector('.activity-phase')!;
  expect(phase.textContent).toContain('等待模型响应…');
  expect(phase.querySelector('.ui-trace-description')?.textContent ?? '').not.toContain('命令失败');
  expect(markup.indexOf('工作中')).toBeLessThan(markup.indexOf('先建立三页结构。'));
  expect(markup.indexOf('先建立三页结构。')).toBeLessThan(markup.indexOf('activity-wave'));
  expect(markup.indexOf('activity-wave')).toBeLessThan(markup.indexOf('activity-phase'));
  expect(markup.indexOf('activity-phase')).toBeLessThan(markup.indexOf('current-plan-dock'));
  expect(markup.match(/等待模型响应…/g)).toHaveLength(1);
  expect(document.querySelector('.ui-plan-source')?.textContent).toContain('模型声明');
});

it('运行标题不收模型正文，正文独立可见且工具仍可展开', async () => {
  const history = [
    call('a', { path: '/src/a.ts' }),
    done('a', { output: 'a' }),
    call('b', { path: '/src/b.ts' }),
    done('b', { output: 'b' }),
  ];
  const streaming = renderStreaming(events([...history, ...inferOpen('live')]), {
    live: frame('live', '核对完毕，现在重写 README。', 'generating'),
  });
  expect(streaming.match(/ui-trace activity-live"/g)).toHaveLength(1);
  // 状态标题与流式正文分别展示。
  expect(streaming).toContain('核对完毕，现在重写 README。');
  expect(streaming).toContain('正在生成回复');
  expect(streaming).not.toContain('查看此前过程');
  expect(streaming).not.toContain('项操作');
  expect(streaming).not.toContain('已检查');
  // 正文提交并继续调用后，标题回到通用状态，已提交说明继续保留。
  const committed = events([
    ...history,
    ...infer('note', '核对完毕，现在重写 README。'),
    call('c', { path: 'README.md', content: '# 新' }),
    done('c', { output: 'ok' }),
    ...inferOpen('live'),
  ]);
  const after = renderStreaming(committed, {});
  expect(after.match(/ui-trace activity-live"/g)).toHaveLength(1);
  expect(after).toContain('核对完毕，现在重写 README。');
  expect(after).toContain('等待模型响应…');
  expect(after).not.toContain('查看此前过程');
  expect(after).not.toContain('已检查');
  const opened = await expandedHistory(committed);
  expect(opened.match(/读取文件/g)).toHaveLength(3);
  expect(opened).toContain('核对完毕，现在重写 README。');
  expect(opened).toContain('README.md');
});

it('展开运行行后流式预览完整显示，不附加块状光标', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: events(inferOpen('live')),
          active: true,
          compact: true,
          progress: { live: frame('live', '正在核对读写的边界', 'generating') },
        }),
      ),
    );
    expect(host.querySelectorAll('.progress-paragraph')).toHaveLength(1);
    // 阶段行本身不是按钮。纯推理时唯一可点的是工作中，点开也没有工具。
    const buttons = [...host.querySelectorAll('.activity-live button')];
    expect(buttons.map((button) => button.textContent)).toEqual([
      expect.stringContaining('工作中'),
    ]);
    expect(host.querySelector('.activity-phase button')).toBeNull();
    expect(host.querySelectorAll('.progress-paragraph')).toHaveLength(1);
    expect(host.querySelector('.progress-paragraph')?.textContent).toContain('正在核对读写的边界');
    expect(host.innerHTML).not.toContain('--streamdown-caret');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('紧凑对话直接展示正式答复，操作统计归入唯一回执', async () => {
  const { JSDOM } = await import('jsdom');
  const markup = renderStreaming(
    events([
      call('read', { path: '/src/a.ts' }),
      done('read', { output: 'source' }),
      ...infer('final', '最终答复正文'),
      { type: 'turn.completed', data: { summary: '最终答复正文', completedAt: 3 } },
    ]),
    {},
    false,
  );
  const document = new JSDOM(markup).window.document;
  expect(document.querySelector('.workspace-turn-heading')).toBeNull();
  expect(document.querySelectorAll('.turn-outcome-bar')).toHaveLength(1);
  // 状态行在正式答复上方，点开的过程紧贴这一行。
  expect(markup.indexOf('1 项操作')).toBeLessThan(markup.indexOf('最终答复正文'));
  expect(document.querySelector('.turn-outcome-bar')?.textContent).toContain('已完成');
});

it('四十次调用后标题只保留通用执行状态，正文与命令细节都不进运行行', () => {
  const prior = Array.from({ length: 40 }, (_, index) => [
    call(`r${index}`, { path: `previous-${index}.ts` }),
    done(`r${index}`, { output: 'ok' }),
  ]).flat();
  const facts = events([
    ...infer('first', '先读项目说明。'),
    ...prior,
    ...infer('compiled', '编译通过，现在验证订单流程。'),
    callTool('test', 'shell', { command: 'mvn test' }),
    {
      type: 'effect.started',
      data: { effectId: 'test', effectType: 'CALL', startedAt: 10, attempt: 1 },
    },
  ]);
  const markup = renderToStaticMarkup(
    createElement(EventTimeline, {
      events: facts,
      compact: true,
      active: true,
      displayTime: 2010,
    }),
  );
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  const action = doc.querySelector('.activity-live')!;
  // 无计划时不把正文或命令写进运行行，只保留「进行中 · 执行命令」这类通用状态。
  expect(action.textContent).toContain('进行中 · 执行命令');
  expect(action.textContent).not.toContain('mvn test');
  expect(action.querySelector('[data-slot="trace-title"]')?.textContent).not.toContain('编译通过');
  expect(action.textContent).toContain('2.0 秒');
  expect(doc.body.textContent).toContain('先读项目说明');
  expect(doc.body.textContent).not.toMatch(/previous-39|工具活动/);
  expect(doc.querySelectorAll('.activity-live')).toHaveLength(1);
  expect(doc.body.textContent).not.toContain('查看此前过程');
});

it('计划存在时运行行标题交给计划当前步骤的执行内容，且不出现绝对路径', () => {
  const facts = events([
    ...planFacts([{ text: '验证订单流程', status: 'in_progress' }]),
    callTool('test', 'shell', { command: 'cd /Users/me/project && mvn test' }),
    {
      type: 'effect.started',
      data: { effectId: 'test', effectType: 'CALL', startedAt: 10, attempt: 1 },
    },
  ]);
  const markup = renderToStaticMarkup(
    createElement(EventTimeline, {
      events: facts,
      compact: true,
      active: true,
      displayTime: 2010,
    }),
  );
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  const action = doc.querySelector('.activity-live')!;
  expect(action.textContent).toContain('进行中 · 执行命令');
  expect(action.textContent).not.toContain('检查代码');
  expect(action.textContent).not.toContain('/Users/me/project');
  expect(action.textContent).not.toContain('mvn test');
});

it('正在执行的工具只显示动作，不显示路径', () => {
  const facts = events([
    ...planFacts([{ text: '验证订单流程', status: 'in_progress' }]),
    callTool('act', 'activity_update', { name: '核对订单', status: '核对订单' }),
    done('act', {
      metadata: {
        activity: {
          activityId: 'a1',
          name: '核对订单',
          status: '核对订单',
          revision: 1,
          isNew: true,
        },
      },
    }),
    callTool('read', 'read', { path: '/src/order.ts' }),
    {
      type: 'effect.started',
      data: { effectId: 'read', effectType: 'CALL', startedAt: 10, attempt: 1 },
    },
  ]);
  const markup = renderToStaticMarkup(
    createElement(EventTimeline, {
      events: facts,
      compact: true,
      active: true,
      displayTime: 2010,
    }),
  );
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  const action = doc.querySelector('.activity-live')!;
  expect(action.textContent).toContain('进行中 · 读取文件');
  expect(action.textContent).not.toContain('读取 order.ts');
  expect(action.textContent).not.toContain('/src/order.ts');
});

it('进入复核后候选正文只进入历史，重放只交付复核后的正式答复', async () => {
  const facts = [
    ...infer('progress', '正在验证结果。'),
    callTool('write', 'write', { path: 'order.java' }),
    done('write', {}),
    ...infer('candidate', '这是复核前的候选正文。'),
    { type: 'completion.review.requested', data: { afterEffectId: 'write', requestedAt: 3 } },
    ...inferOpen('review'),
  ];
  const waiting = renderStreaming(events(facts), {});
  expect(waiting).toContain('正在验证结果。');
  expect(waiting).not.toContain('候选正文');
  const preview = renderStreaming(events(facts), {
    review: frame('review', '复核完成。', 'generating'),
  });
  // 候选答复保持折叠，复核进度正文与状态分别可见。
  expect(preview).toContain('正在生成回复');
  expect(preview).toContain('复核完成。');
  expect(preview).toContain('正在验证结果。');
  const closed = events([
    ...facts,
    infer('review', '复核完成。')[1]!,
    { type: 'turn.completed', data: { stopReason: 'respond', completedAt: 9 } },
  ]);
  expect(renderCompact(closed)).not.toContain('候选正文');
  expect(renderCompact(closed)).toContain('复核完成。');
});

it('未知对账表单优先，批准后授权回执回到运行行内并保留命令自己的结果', async () => {
  const facts = [
    call('ask', { command: 'mvn test' }),
    suspended,
    {
      type: 'effect.unknown',
      data: { effectId: 'ask', lastKnownStatus: 'started', detectedAt: 2 },
    },
  ];
  const pending = renderToStaticMarkup(
    createElement(EventTimeline, {
      compact: true,
      events: events(facts),
      active: true,
      pendingInteraction: {
        turnId: 't',
        effectId: 'ask',
        content: createElement('button', null, '确认实际结果'),
      },
    }),
  );
  expect(pending.match(/确认实际结果/g)).toHaveLength(1);
  expect(pending).not.toContain('execution-stage-footer');
  expect(pending).not.toContain('activity-live');
  const answeredFacts = [
    call('ask', { command: 'mvn test' }),
    suspended,
    { type: 'effect.resumed', data: { effectId: 'ask', kind: 'human' } },
    {
      type: 'effect.failed',
      data: { effectId: 'ask', effectType: 'CALL', error: { message: '测试失败' } },
    },
  ];
  // 授权后回执回到运行行内，不再在行外单独占一行。
  const running = renderCompact(events(answeredFacts), true);
  expect(running.match(/ui-trace activity-live"/g)).toHaveLength(1);
  expect(running).not.toContain('已授权本次命令');
  const answered = await expandedHistory(events(answeredFacts));
  expect(answered).toContain('已授权本次命令');
  expect(answered).toContain('测试失败');
  expect(answered).not.toContain('已回答');
});

it('排队消息前后的进展按位置收敛，后一段不会移入前一段历史', async () => {
  const input = {
    id: 'input',
    agentId: 'a',
    seq: 5,
    ts: 5,
    fact: {
      scope: 'agent',
      event: {
        type: 'input.accepted',
        data: {
          command: 'followUp',
          input: '用户追加问题',
          receivedAt: 5,
        },
      },
    },
  } as TimelineEvent;
  const ordered = [
    ...events(infer('before', '补充前的活动')),
    input,
    ...events(infer('after', '补充后的进展')).map((item) => ({ ...item, seq: item.seq + 6 })),
  ];
  const markup = renderCompact(ordered, true);
  // 补充输入之前的过程收成一行；之后的活动是另一行，不移入前面的行。
  expect(markup.match(/ui-trace activity-live"/g)).toHaveLength(2);
  // 用户输入只出现一次，两段进展都不进折叠行。
  expect(markup.match(/用户追加问题/g)).toHaveLength(1);
  expect(markup).not.toContain('补充前的活动');
  expect(markup).toContain('补充后的进展');
  expect(markup).not.toContain('查看此前过程');
});

it('终态操作数覆盖补充消息两侧，展开后按顺序列出全部五项操作', async () => {
  const before = events([
    call('first', { path: '/src/first.ts' }),
    done('first', { output: 'first' }),
    call('second', { path: '/src/second.ts' }),
    done('second', { output: 'second' }),
    call('third', { path: '/src/third.ts' }),
    done('third', { output: 'third' }),
  ]);
  const input: TimelineEvent = {
    id: 'input',
    agentId: 'a',
    seq: before.length,
    ts: before.length,
    fact: {
      scope: 'agent',
      event: {
        type: 'input.accepted',
        data: {
          inputId: 'follow-up',
          command: 'followUp',
          input: '用户追加问题',
          receivedAt: before.length,
        },
      },
    },
  };
  const after = events([
    call('fourth', { path: '/src/fourth.ts' }),
    done('fourth', { output: 'fourth' }),
    call('fifth', { path: '/src/fifth.ts' }),
    {
      type: 'effect.unknown',
      data: { effectId: 'fifth', lastKnownStatus: 'started', detectedAt: 10 },
    },
    { type: 'turn.failed', data: { error: { message: '执行超时' }, completedAt: 11 } },
  ]).map((event, index) => ({ ...event, id: `after:${index}`, seq: input.seq + 1 + index }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: false,
          events: [...before, input, ...after],
        }),
      ),
    );
    expect(host.textContent?.indexOf('读取 3 次')).toBeLessThan(
      host.textContent!.indexOf('用户追加问题'),
    );
    const trigger = host.querySelector<HTMLButtonElement>('.turn-outcome-work')!;
    expect(trigger.getAttribute('aria-label')).toContain('5 项操作');
    await act(async () => trigger.click());
    const drawer = host.querySelector('.turn-outcome-drawer')!;
    expect(drawer.textContent).toContain('查看文件');
    expect(drawer.textContent).not.toContain('first.ts');
    const waves = [...drawer.querySelectorAll<HTMLButtonElement>('.activity-wave-trigger')];
    for (const wave of waves) await act(async () => wave.click());
    const tools = [...drawer.querySelectorAll('.ui-tool-line')];
    expect(tools.map((tool) => tool.textContent?.match(/\w+\.ts/)?.[0])).toEqual([
      'first.ts',
      'second.ts',
      'third.ts',
      'fourth.ts',
      'fifth.ts',
    ]);
    expect(tools.at(-1)?.textContent).toContain('结果未知');
    expect(drawer.textContent).not.toContain('用户追加问题');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('手动展开后终态不收走历史，手动关闭后可从最终回执重新查看', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    const facts = [
      ...infer('previous', '先检查目录'),
      call('read'),
      done('read', {}),
      ...infer('next', '开始验证'),
    ];
    await act(async () =>
      root.render(
        createElement(EventTimeline, { events: events(facts), compact: true, active: true }),
      ),
    );
    const history = host.querySelector<HTMLButtonElement>('.activity-live button')!;
    await act(async () => history.click());
    expect(host.textContent).toContain('先检查目录');
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: false,
          events: events([
            ...facts,
            ...infer('final', '验证完毕'),
            { type: 'turn.completed', data: { stopReason: 'respond', completedAt: 12 } },
          ]),
        }),
      ),
    );
    expect(host.textContent).toContain('验证完毕');
    const recordsTrigger = host.querySelector<HTMLButtonElement>('.turn-outcome-work')!;
    expect(recordsTrigger.textContent).not.toContain('项操作');
    expect(recordsTrigger.getAttribute('aria-label')).toContain('1 项操作');
    await act(async () => recordsTrigger.click());
    expect(host.textContent).toContain('查看文件');
    const drawer = host.querySelector('.turn-outcome-drawer')!;
    expect(host.innerHTML.indexOf('turn-outcome-drawer')).toBeLessThan(
      host.innerHTML.indexOf('turn-outcome-body'),
    );
    expect(drawer.textContent).toContain('查看文件');
    expect(drawer.textContent).toContain('先检查目录');
    expect(drawer.textContent).toContain('开始验证');
    expect(drawer.textContent).not.toContain('验证完毕');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('批量只读以一个当前动作展示，并明确本批子项数', () => {
  const facts = events([
    {
      type: 'effect.created',
      data: {
        effectId: 'batch',
        createdAt: 1,
        effect: {
          type: 'CALL_BATCH',
          calls: ['a.ts', 'b.ts'].map((path) => ({ target, input: { path } })),
        },
      },
    },
  ]);
  const markup = renderCompact(facts, true);
  expect(markup).toContain('1 批 · 2 项');
  expect(markup).toContain('等待执行');
  expect(markup.match(/ui-trace activity-live"/g)).toHaveLength(1);
  expect(markup).not.toContain('execution-stage-footer');
});

it('终态操作数按展开的批次子项计数，纯计划进度更新不占一项', () => {
  const calls = ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ target, input: { path } }));
  const markup = renderCompact(
    events([
      ...planFacts([{ text: '分析代码', status: 'in_progress' }]),
      call('plan-progress', { action: 'update', planId: 'work', expectedRevision: 1 }),
      done('plan-progress', {
        metadata: {
          plan: {
            planId: 'work',
            title: '检查代码',
            revision: 2,
            steps: [{ text: '分析代码', status: 'completed' }],
          },
        },
      }),
      {
        type: 'effect.created',
        data: {
          effectId: 'batch',
          createdAt: 3,
          effect: { type: 'CALL_BATCH', calls },
        },
      },
      {
        type: 'effect.completed',
        data: {
          effectId: 'batch',
          effectType: 'CALL_BATCH',
          finishedAt: 4,
          durationMs: 1,
          result: {
            results: calls.map(() => ({ status: 'completed', result: { value: 'source' } })),
          },
        },
      },
      { type: 'turn.completed', data: { completedAt: 5, summary: '核对完毕' } },
    ]),
  );
  // 计划另有入口；三条批次子调用才计入操作。
  expect(markup).toContain('3 项操作');
});

it('接到终态之后不再显示过期快照中的批准按钮', () => {
  const markup = renderToStaticMarkup(
    createElement(EventTimeline, {
      events: events([
        call('ask', { command: 'mvn test' }),
        suspended,
        { type: 'turn.cancelled', data: { completedAt: 4, reason: 'user' } },
      ]),
      active: true,
      compact: true,
      pendingInteraction: {
        turnId: 't',
        effectId: 'ask',
        content: createElement('button', null, '允许本次'),
      },
    }),
  );
  expect(markup).toContain('已停止');
  expect(markup).not.toContain('允许本次');
});

it('结束后的历史过程写清搜索失败与计划记录，用户图片不露出冗余占位文本', async () => {
  const searchFail = [
    callTool('g1', 'grep', { pattern: 'foo' }),
    {
      type: 'effect.failed',
      data: {
        effectId: 'g1',
        effectType: 'CALL',
        error: { message: 'timeout' },
        finishedAt: 3,
        durationMs: 4,
      },
    },
  ];
  const plan = planFacts([
    { text: '步骤一', status: 'pending' },
    { text: '步骤二', status: 'pending' },
  ]);
  const timelineEvents: TimelineEvent[] = [
    {
      id: 'u1',
      agentId: 'a',
      seq: 0,
      ts: 0,
      fact: {
        scope: 'agent',
        event: {
          type: 'input.accepted',
          data: {
            inputId: 'i1',
            command: 'send',
            receivedAt: 0,
            input: {
              content: [
                { type: 'text', text: '看这张图' },
                { type: 'image', mediaType: 'image/png', data: 'AAAA' },
              ],
            },
          },
        },
      },
    } as TimelineEvent,
    ...events([
      ...searchFail,
      ...plan,
      ...infer('final', '最终结论'),
      { type: 'turn.completed', data: { summary: '最终结论', completedAt: 10 } },
    ]).map((event, idx) => ({ ...event, seq: idx + 1 }) as TimelineEvent),
  ];
  const html = renderToStaticMarkup(
    createElement(EventTimeline, {
      compact: true,
      active: false,
      events: timelineEvents,
    }),
  );
  expect(html).toContain('看这张图');
  expect(html).toContain('id="input-0"');
  expect(html).not.toContain('[image]');
  expect(html).toContain('查看大图');
  expect(html).not.toContain('部分完成');
  expect(html).toContain('>计划</span>');
  expect(html).toContain('0/2');
  expect(html).not.toContain('计划 · 检查代码');
  expect(html).toContain('1 项操作');
  expect(html.indexOf('1 项操作')).toBeLessThan(html.indexOf('最终结论'));
});

it('简版纯问答不渲染底部完成栏，保留最终答复与悬停操作', () => {
  const html = renderToStaticMarkup(
    createElement(EventTimeline, {
      compact: true,
      active: false,
      events: events([
        ...infer('final', '普通问答回复'),
        { type: 'turn.completed', data: { summary: '普通问答回复', completedAt: 5 } },
      ]),
    }),
  );
  expect(html).toContain('普通问答回复');
  expect(html).not.toContain('turn-execution-receipt');
  expect(html).not.toContain('turn-outcome-bar');
  expect(html).toContain('复制答复');
});

it('失败终态存在未知结果操作时，明确提示原操作是否生效仍需核实', () => {
  const html = renderCompact(
    events([
      ...infer('p1', '已读取规范并开始检查。'),
      callTool('sh', 'shell', { command: 'pnpm test' }),
      {
        type: 'effect.unknown',
        data: { effectId: 'sh', lastKnownStatus: 'started', detectedAt: 2 },
      },
      { type: 'turn.failed', data: { error: { message: '执行超时' }, completedAt: 5 } },
    ]),
  );
  expect(html).not.toContain('turn-outcome-status');
  expect(html).toContain('执行超时');
  expect(html).toContain('已读取规范并开始检查。');
  expect(html).toContain('原操作是否生效仍需核实');
});

it.each(['edit', 'write'])('%s 失败的文件调用标题只表达动作，不声称已修改文件', (capability) => {
  const markup = renderStreaming(
    events([
      ...infer('first', '先修改文件。'),
      callTool('edit-file', capability, { path: '/src/a.ts' }),
      {
        type: 'effect.failed',
        data: {
          effectId: 'edit-file',
          effectType: 'CALL',
          error: { message: '需要确认' },
          reason: '需要确认',
          finishedAt: 2,
        },
      },
      ...inferOpen('live'),
    ]),
    {},
  );
  const document = new DOMParser().parseFromString(markup, 'text/html');
  const wave = document.querySelector('.activity-wave-trigger');
  expect(wave?.textContent).toContain('修改文件');
  expect(wave?.textContent).not.toContain('修改了文件');
  expect(wave?.textContent).toContain('调用需关注');
});

it('展开工具波时仅命令预览使用等宽标记，工具名称不继承摘要标题字重', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          compact: true,
          active: false,
          onInspectActivity: () => {},
          events: events([
            callTool('grep', 'grep', { pattern: 'foo|bar', path: '/repo' }),
            done('grep', { output: 'ok', metadata: { search: { count: 2 } } }),
            callTool('sh', 'shell', { command: 'pnpm test --run', cwd: '/repo' }),
            done('sh', {
              output: 'ok',
              metadata: {
                command: {
                  command: 'pnpm test --run',
                  cwd: '/repo',
                  stdout: 'ok',
                  stderr: '',
                  exitCode: 0,
                },
              },
            }),
            { type: 'turn.failed', data: { error: { message: '模型服务异常' }, completedAt: 5 } },
          ]),
        }),
      ),
    );
    const work = host.querySelector<HTMLButtonElement>('.turn-outcome-work')!;
    await act(async () => work.click());
    expect(host.querySelector('.turn-outcome-drawer')?.textContent).not.toContain('查看全部活动');
    const waveTrigger = host.querySelector<HTMLButtonElement>('.activity-wave-trigger')!;
    await act(async () => waveTrigger.click());
    const lines = [...host.querySelectorAll('.turn-outcome-drawer .ui-tool-line')];
    expect(lines).toHaveLength(2);
    // 真实工具波必须接入公共限高视口，仅调整旧历史分支不能保护主对话。
    const scroll = host.querySelector('.activity-wave .conversation-tool-scroll')!;
    expect(scroll.querySelector('[data-slot="scroll-area-viewport"]')).not.toBeNull();
    expect(lines.every((line) => scroll.contains(line))).toBe(true);
    expect(scroll.contains(waveTrigger)).toBe(false);

    const grepDesc = lines[0]!.querySelector('.ui-trace-description')!;
    const cmdDesc = lines[1]!.querySelector('.ui-trace-description')!;
    expect(grepDesc.getAttribute('data-code')).toBeNull();
    expect(cmdDesc.getAttribute('data-code')).toBe('true');
    expect(cmdDesc.getAttribute('title')).toBe('pnpm test --run');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
