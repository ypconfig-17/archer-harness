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
    expect(host.textContent).not.toContain('报告写入失败');
    await act(async () => host.querySelector<HTMLButtonElement>('.activity-live button')!.click());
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
    // 已回答记录与随后的公开反馈都收在运行行内，折叠时都不渲染。
    expect(host.textContent).not.toContain('按你的选择，继续核对已加载内容');
    expect(host.innerHTML).not.toContain('需要你的确认');
    expect(host.innerHTML).not.toContain('已回答');
    await act(async () => host.querySelector<HTMLButtonElement>('.activity-live button')!.click());
    expect(host.textContent).toContain('已回答');
    // 展开区内「已回答」仍排在反馈正文之前。
    expect(host.innerHTML.indexOf('已回答')).toBeLessThan(host.innerHTML.indexOf('按你的选择'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
