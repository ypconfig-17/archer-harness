// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useConversationScroll } from '../../../apps/desktop/renderer/src/hooks/use-conversation-scroll';
import type { TimelineEvent } from '../../../apps/desktop/renderer/src/lib/conversation';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const observers = new Set<() => void>();
vi.stubGlobal(
  'ResizeObserver',
  class {
    constructor(private readonly callback: () => void) {
      observers.add(callback);
    }
    observe() {}
    disconnect() {
      observers.delete(this.callback);
    }
  },
);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const unmount of cleanup.splice(0)) unmount();
});

function fact(seq: number, fact: TimelineEvent['fact']): TimelineEvent {
  return { id: `a:${seq}`, agentId: 'a', seq, ts: seq, fact };
}

function accepted(seq: number, inputId: string, command: 'send' | 'followUp' = 'send') {
  return fact(seq, {
    scope: 'agent',
    event: {
      type: 'input.accepted',
      data: {
        inputId,
        requestId: inputId,
        command,
        input: '问题',
        allowShell: false,
        receivedAt: seq,
      },
    },
  });
}

function start(seq: number, turnId: string, inputId: string) {
  return [
    fact(seq, { scope: 'agent', event: { type: 'input.consumed', data: { inputId, turnId } } }),
    fact(seq + 1, {
      scope: 'turn',
      turnId,
      turnSeq: 1,
      event: { type: 'turn.created', data: { inputId, turnId, createdAt: seq, allowShell: false } },
    }),
  ];
}

function finish(seq: number, turnId: string) {
  return fact(seq, {
    scope: 'turn',
    turnId,
    turnSeq: 2,
    event: { type: 'turn.completed', data: { completedAt: seq, summary: '答复' } },
  });
}

function mountConversation(sessionKey?: string) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let mounted = true;
  function unmount() {
    if (!mounted) return;
    act(() => root.unmount());
    host.remove();
    mounted = false;
  }
  cleanup.push(unmount);
  let viewportHeight = 400;
  const paddingTop = 20;
  const paddingBottom = 24;
  let y = 0;
  let layout = { end: 0, anchors: {} as Record<string, number> };
  let controls: ReturnType<typeof useConversationScroll>;

  function Reader({ events, children }: { events: readonly TimelineEvent[]; children: ReactNode }) {
    controls = useConversationScroll(events, true, false, sessionKey);
    return createElement(
      'div',
      {
        ref: controls.scroll,
        onScroll: controls.onScroll,
        style: { paddingTop, paddingBottom },
      },
      createElement('div', null, children),
    );
  }

  function viewport() {
    return host.firstElementChild as HTMLDivElement;
  }

  return {
    unmount,
    render(events: readonly TimelineEvent[], end: number, anchors: Record<string, number>) {
      layout = { end, anchors };
      act(() => {
        root.render(
          createElement(Reader, {
            events,
            children: Object.keys(anchors).map((id) => createElement('div', { key: id, id })),
          }),
        );
      });
    },
    // jsdom 未实现布局。坐标随滚动更新，滚动位置按内容、内边距与尾部留白夹紧。
    installLayout() {
      const node = viewport();
      const scrollHeight = () => {
        const space =
          Number.parseFloat(node.style.getPropertyValue('--conversation-tail-space')) || 0;
        return Math.max(viewportHeight, layout.end + paddingBottom + space);
      };
      Object.defineProperties(node, {
        clientHeight: { get: () => viewportHeight },
        scrollHeight: { get: scrollHeight },
        scrollTop: {
          get: () => y,
          set: (value: number) => {
            y = Math.max(0, Math.min(value, scrollHeight() - viewportHeight));
          },
        },
      });
      vi.spyOn(node, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, 0, 600, viewportHeight),
      );
      const content = node.firstElementChild!;
      vi.spyOn(content, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, paddingTop - y, 600, layout.end - paddingTop),
      );
      // 当前轮读数用 querySelectorAll 取锚点；这些节点的坐标同样按滚动位置模拟。
      const patchAnchors = () => {
        for (const element of Array.from(document.querySelectorAll<HTMLElement>('[id^="turn-"]'))) {
          element.getBoundingClientRect = () =>
            new DOMRect(0, (layout.anchors[element.id] ?? 0) - y, 600, 0);
        }
      };
      patchAnchors();
      const find = document.getElementById.bind(document);
      const lookup = vi.spyOn(document, 'getElementById').mockImplementation((id) => {
        const element = find(id);
        if (element && layout.anchors[id] !== undefined) {
          element.getBoundingClientRect = () => new DOMRect(0, layout.anchors[id]! - y, 600, 0);
        }
        return element;
      });
      cleanup.push(() => lookup.mockRestore());
      this.resize();
    },
    resize(end = layout.end, height = viewportHeight) {
      viewportHeight = height;
      layout.end = end;
      act(() => observers.forEach((callback) => callback()));
    },
    scroll(top: number) {
      viewport().scrollTop = top;
      act(() => viewport().dispatchEvent(new Event('scroll')));
    },
    get toolHeightLimit() {
      return viewport().style.getPropertyValue('--conversation-tool-viewport-limit');
    },
    get top() {
      return viewport().scrollTop;
    },
    get controls() {
      return controls;
    },
  };
}

const initial = [...start(1, 't1', 'i1'), finish(3, 't1')];

it('主动发送从历史跳到用户气泡，短答完成和流式增长都保持起点', () => {
  const view = mountConversation();
  view.render(initial, 1000, { 'turn-t1': 20 });
  view.installLayout();
  view.scroll(250);
  act(() => view.controls.expectTurn('i2'));

  const sent = [...initial, accepted(4, 'i2')];
  const anchors = { 'turn-t1': 20, 'input-4': 1020, 'turn-t2': 1080 };
  view.render(sent, 1060, anchors);
  expect(view.top).toBe(250);
  const started = [...sent, ...start(5, 't2', 'i2')];
  view.render(started, 1130, anchors);
  expect(view.top).toBe(1000);
  expect(view.controls.awayFromLatest).toBe(false);

  view.scroll(1000);
  view.resize(1600);
  expect(view.top).toBe(1000);
  expect(view.controls.awayFromLatest).toBe(true);

  view.render([...started, finish(7, 't2')], 1160, anchors);
  expect(view.top).toBe(1000);
  expect(view.controls.awayFromLatest).toBe(false);
});

it('少量历史尚不足一屏时也能把新问题滚到阅读区上方', () => {
  const view = mountConversation();
  view.render(initial, 100, { 'turn-t1': 20 });
  view.installLayout();
  view.render([...initial, accepted(4, 'i2'), ...start(5, 't2', 'i2')], 215, {
    'turn-t1': 20,
    'input-4': 120,
    'turn-t2': 172,
  });
  expect(view.top).toBe(100);
});

it('排队输入在真正启动时才定位，翻历史时保留位置并可返回本轮', () => {
  const view = mountConversation();
  const running = start(1, 't1', 'i1');
  const anchors = { 'turn-t1': 20, 'input-3': 600, 'turn-t2': 1020, 'turn-t3': 1220 };
  view.render(running, 550, anchors);
  view.installLayout();

  const queued = [...running, accepted(3, 'i2', 'followUp'), finish(4, 't1')];
  view.render(queued, 1000, anchors);
  expect(view.top).toBe(758);
  const second = [...queued, ...start(5, 't2', 'i2')];
  view.render(second, 1100, anchors);
  expect(view.top).toBe(1000);

  view.scroll(300);
  const third = [
    ...second,
    accepted(7, 'i3', 'followUp'),
    finish(8, 't2'),
    ...start(9, 't3', 'i3'),
  ];
  view.render(third, 1780, anchors);
  expect(view.top).toBe(300);
  expect(view.controls.awayFromLatest).toBe(true);
  act(() => view.controls.jumpToLatest());
  expect(view.top).toBe(1200);
  act(() => view.controls.jumpToLatest());
  expect(view.top).toBe(1538);
});

it('定位条的高亮跟着阅读位置走，跳转后立即换到目标轮次', () => {
  const view = mountConversation();
  const anchors = { 'turn-t1': 20, 'turn-t2': 1020 };
  const events = [
    ...start(1, 't1', 'i1'),
    finish(3, 't1'),
    ...start(4, 't2', 'i2'),
    finish(6, 't2'),
  ];
  // 内容留足高度，滚动位置不会被尾部留白夹回顶端。
  view.render(events, 2200, anchors);
  view.installLayout();

  view.scroll(500);
  expect(view.controls.currentTurnId).toBe('t1');

  // 滚过第二轮锚点：锚点坐标随滚动位置变化，当前轮换成 t2。
  view.scroll(1100);
  expect(view.controls.currentTurnId).toBe('t2');

  view.scroll(0);
  expect(view.controls.currentTurnId).toBe('t1');

  act(() => view.controls.jumpToHistory('t2'));
  expect(view.controls.currentTurnId).toBe('t2');
});

it('切回手动阅读的会话恢复原位，后台增长与展开不拉回末尾', () => {
  const first = mountConversation('manual-session');
  first.render(initial, 1400, { 'turn-t1': 20 });
  first.installLayout();
  first.scroll(300);
  first.unmount();

  const returned = mountConversation('manual-session');
  returned.render(initial, 1600, { 'turn-t1': 20 });
  returned.installLayout();
  expect(returned.top).toBe(300);
  expect(returned.controls.awayFromLatest).toBe(true);
  returned.resize(1900);
  expect(returned.top).toBe(300);
});

it('跟随最新的会话切回后仍跟随，底部留白可以滚入且不算新内容', () => {
  const first = mountConversation('latest-session');
  first.render(initial, 1400, { 'turn-t1': 20 });
  first.installLayout();
  expect(first.top).toBe(1158);
  expect(first.controls.awayFromLatest).toBe(false);
  first.unmount();

  const returned = mountConversation('latest-session');
  returned.render(initial, 1600, { 'turn-t1': 20 });
  returned.installLayout();
  expect(returned.top).toBe(1358);
  expect(returned.controls.awayFromLatest).toBe(false);
  returned.scroll(1100);
  returned.resize(1800);
  expect(returned.top).toBe(1100);
  act(() => returned.controls.jumpToLatest());
  expect(returned.top).toBe(1558);
});

it('不同会话不继承彼此的阅读位置', () => {
  const first = mountConversation('isolated-a');
  first.render(initial, 1400, { 'turn-t1': 20 });
  first.installLayout();
  first.scroll(100);
  first.unmount();
  const other = mountConversation('isolated-b');
  other.render(initial, 1400, { 'turn-t1': 20 });
  other.installLayout();
  expect(other.top).toBe(1158);
});

it('工具明细限高跟随真实会话视口缩放，为其他正文保留空间', () => {
  const view = mountConversation();
  view.render(initial, 1000, { 'turn-t1': 20 });
  view.installLayout();
  expect(view.toolHeightLimit).toBe('240px');
  view.resize(1000, 600);
  expect(view.toolHeightLimit).toBe('360px');
  view.resize(1000, 300);
  expect(view.toolHeightLimit).toBe('180px');
});
