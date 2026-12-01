// @vitest-environment jsdom
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PatternPreview } from '../../../apps/desktop/renderer/src/ui/ai-ui/playground/Patterns';
import {
  patternEvents,
  type PatternScene,
} from '../../../apps/desktop/renderer/src/ui/ai-ui/playground/pattern-events';
import { EventTimeline } from '../../../apps/desktop/renderer/src/ui/workspace/EventTimeline';

it('六种完整场景使用正式时间线与正文阅读器，场景边界保持不同', () => {
  const scenes: PatternScene[] = [
    'no-plan',
    'running',
    'completed',
    'confirmation',
    'failed',
    'history',
  ];
  for (const scene of scenes) {
    const html = renderToStaticMarkup(createElement(PatternPreview, { scene }));
    expect(html).toContain('class="transcript"');
    expect(html).toContain('与 Desktop 共用 EventTimeline');
    expect(html).not.toContain('演示不发送</button>');
    if (scene === 'no-plan') expect(html).not.toContain('aria-label="计划事件"');
    if (scene === 'running') expect(html.match(/current-plan-dock/g)).toHaveLength(1);
    if (scene === 'confirmation') expect(html).toContain('需要你的确认');
    if (scene === 'completed') {
      expect(html).toContain('aria-label="最终答复"');
      expect(html).toContain('<table');
      expect(html).toContain('消息与活动顺序');
    }
  }
});

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it('失败回执与模型说明留在展开区，折叠行只保留进度', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: patternEvents('failed'),
          compact: true,
          active: true,
          displayTime: Date.UTC(2026, 0, 1, 10, 24, 4),
        }),
      ),
    );
    expect(host.textContent).not.toContain('执行失败');
    expect(host.textContent).toContain('报告写入失败');
    const waves = [...host.querySelectorAll<HTMLButtonElement>('.activity-wave-trigger')];
    for (const wave of waves) await act(async () => wave.click());
    expect(host.textContent).toContain('执行失败');
    expect(host.textContent).toContain('报告写入失败');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('回答后记录回到运行行内原位，继续公开反馈，不留下等待卡片', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(EventTimeline, {
          events: patternEvents('confirmation', true),
          compact: true,
          active: true,
          displayTime: Date.UTC(2026, 0, 1, 10, 24, 4),
        }),
      ),
    );
    // 已回答记录随操作收起，随后的公开说明在标题下默认可读。
    expect(host.textContent).toContain('按你的选择，继续核对已加载内容');
    expect(host.innerHTML).not.toContain('需要你的确认');
    expect(host.innerHTML).not.toContain('已回答');
    const waves = [...host.querySelectorAll<HTMLButtonElement>('.activity-wave-trigger')];
    for (const wave of waves) await act(async () => wave.click());
    expect(host.textContent).toContain('已回答');
    // 说明独立于操作投影，展开交互不会再次渲染同一句正文。
    expect(host.textContent?.match(/按你的选择，继续核对已加载内容/g)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
