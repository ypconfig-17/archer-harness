import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { TimelineEvent } from '../lib/conversation';

type TurnStart = { id: string; seq: number; inputSeq?: number; requestId?: string };
type ReadingMode = 'latest' | 'turn' | 'manual';
type ReadingPosition = {
  top: number;
  mode: ReadingMode;
  reservedTurn?: string;
  seq?: number;
};

// 阅读位置是 Renderer 的临时界面状态，不进入 Agent 事实；有界缓存避免长期切换积累。
const readingPositions = new Map<string, ReadingPosition>();

/** 排队与补充输入都可能早于新轮次；只有已提交的 Turn 起点触发轮次定位。 */
function latestTurnStart(events: readonly TimelineEvent[]): TurnStart | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const { fact, seq } = events[index]!;
    if (fact.scope !== 'turn' || fact.event.type !== 'turn.created') continue;
    const turn = { id: fact.turnId, seq };
    const accepted = events[index - 2];
    const consumed = events[index - 1]?.fact;
    // 同批直接启动时，用户气泡紧邻轮次起点。较早入队的气泡保留在接受输入的位置。
    if (
      accepted?.seq === seq - 2 &&
      accepted.fact.scope === 'agent' &&
      accepted.fact.event.type === 'input.accepted' &&
      accepted.fact.event.data.inputId === fact.event.data.inputId &&
      consumed?.scope === 'agent' &&
      consumed.event.type === 'input.consumed' &&
      consumed.event.data.turnId === turn.id
    ) {
      return { ...turn, inputSeq: accepted.seq, requestId: accepted.fact.event.data.requestId };
    }
    return turn;
  }
}

function inViewport(viewport: HTMLDivElement, id: string) {
  const element = viewport.ownerDocument.getElementById(id);
  return element && viewport.contains(element) ? element : null;
}

function alignedTop(viewport: HTMLDivElement, element: HTMLElement) {
  const inset = Number.parseFloat(getComputedStyle(viewport).paddingTop) || 0;
  return (
    viewport.scrollTop +
    element.getBoundingClientRect().top -
    viewport.getBoundingClientRect().top -
    inset
  );
}

/** 新轮定位到开头；随后保留阅读起点。手动阅读交给浏览器锚定可见内容。 */
export function useConversationScroll(
  events: readonly TimelineEvent[],
  enabled: boolean,
  emptySession: boolean,
  sessionKey?: string,
) {
  const scroll = useRef<HTMLDivElement>(null);
  const latestTurn = useRef<TurnStart | undefined>(undefined);
  const seenSeq = useRef<number | undefined>(undefined);
  const expectedRequest = useRef<string | null>(null);
  const reservedTurn = useRef<string | undefined>(undefined);
  const mode = useRef<ReadingMode>('latest');
  const lastTop = useRef(0);
  const restored = useRef(false);
  const pendingTop = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    return () => {
      if (!sessionKey || !restored.current) return;
      readingPositions.delete(sessionKey);
      readingPositions.set(sessionKey, {
        top: lastTop.current,
        mode: mode.current,
        reservedTurn: reservedTurn.current,
        seq: seenSeq.current,
      });
      if (readingPositions.size > 100) {
        readingPositions.delete(readingPositions.keys().next().value!);
      }
    };
  }, [sessionKey]);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  // 当前阅读位置只用于定位条高亮；它不是执行事实，刷新会话后重新从可见内容推导。
  const [currentTurnId, setCurrentTurnId] = useState<string | undefined>(undefined);

  /** 取最后一个顶端不高于视口内容顶端的 Turn，作为「正在读的那一轮」。 */
  const readingTurnId = useCallback((viewport: HTMLDivElement) => {
    const inset = Number.parseFloat(getComputedStyle(viewport).paddingTop) || 0;
    const line = viewport.getBoundingClientRect().top + inset + 1;
    const anchors = viewport.querySelectorAll<HTMLElement>('[id^="turn-"]');
    let current = anchors[0]?.id.slice('turn-'.length);
    for (const anchor of anchors) {
      if (anchor.getBoundingClientRect().top > line) break;
      current = anchor.id.slice('turn-'.length);
    }
    return current;
  }, []);

  // 相同身份直接复用旧状态，滚动时不会因为重复读数触发额外渲染。
  const reportCurrentTurn = useCallback(
    (viewport: HTMLDivElement) => {
      const id = readingTurnId(viewport);
      setCurrentTurnId((previous) => (previous === id ? previous : id));
    },
    [readingTurnId],
  );

  const updateLatestButton = useCallback((viewport: HTMLDivElement) => {
    const contentBottom = viewport.firstElementChild?.getBoundingClientRect().bottom;
    const viewportBottom = viewport.getBoundingClientRect().top + viewport.clientHeight;
    setAwayFromLatest(contentBottom !== undefined && contentBottom > viewportBottom + 1);
  }, []);

  const turnTop = useCallback((viewport: HTMLDivElement) => {
    const turn = latestTurn.current;
    if (!turn) return undefined;
    const input =
      turn.inputSeq === undefined ? null : inViewport(viewport, `input-${turn.inputSeq}`);
    const anchor = input ?? inViewport(viewport, `turn-${turn.id}`);
    return anchor ? Math.max(0, alignedTop(viewport, anchor)) : undefined;
  }, []);

  const syncViewport = useCallback(() => {
    const viewport = scroll.current;
    const content = viewport?.firstElementChild;
    if (!viewport?.clientHeight || !content || !restored.current) return;
    // 使用真实阅读视口而非窗口高度，输入区或检查器改变布局时仍为正文保留空间。
    // 先更新限高再测量内容，跟随定位才能使用收紧后的工具列表高度。
    viewport.style.setProperty(
      '--conversation-tool-viewport-limit',
      `${Math.floor(viewport.clientHeight * 0.6)}px`,
    );
    const end =
      viewport.scrollTop +
      content.getBoundingClientRect().bottom -
      viewport.getBoundingClientRect().top;
    const bottomInset = Number.parseFloat(getComputedStyle(viewport).paddingBottom) || 0;
    const bottom = end + bottomInset - viewport.clientHeight;
    const top =
      reservedTurn.current && reservedTurn.current === latestTurn.current?.id
        ? turnTop(viewport)
        : undefined;
    // 正文不足一屏时，末尾坐标可为负，留白还要补齐这段未用高度。短回复结束也保留留白。
    // 尾部至少留出三分之一视口，让最后一段可向上滚到舒适的阅读位置。
    // 新轮次顶部定位仍可申请更多留白，不能被这段最小留白缩短。
    const minimumSpace = Math.ceil(viewport.clientHeight / 3);
    const space = Math.max(minimumSpace, top === undefined ? 0 : Math.ceil(top - bottom));
    viewport.style.setProperty('--conversation-tail-space', `${space}px`);

    if (pendingTop.current !== undefined) {
      // 必须先恢复尾部空间再设位置，否则浏览器会把旧位置夹到新的滚动边界。
      viewport.scrollTop = pendingTop.current;
      pendingTop.current = undefined;
      lastTop.current = viewport.scrollTop;
    } else if (mode.current !== 'manual') {
      viewport.scrollTop =
        mode.current === 'turn' && top !== undefined
          ? top
          : Math.max(bottom + minimumSpace, top ?? 0);
      lastTop.current = viewport.scrollTop;
    }
    updateLatestButton(viewport);
    reportCurrentTurn(viewport);
    // 滚动条宽度随平台与内容变化；页签与正文列共用同一横向中心，因此把它交给 CSS。
    const column = viewport.closest('.conversation-column');
    if (column instanceof HTMLElement) {
      column.style.setProperty(
        '--reading-gutter',
        `${Math.max(0, viewport.offsetWidth - viewport.clientWidth)}px`,
      );
    }
  }, [turnTop, updateLatestButton, reportCurrentTurn]);

  useLayoutEffect(() => {
    if (!enabled || (!emptySession && events.length === 0)) return;
    if (!restored.current) {
      const saved = sessionKey ? readingPositions.get(sessionKey) : undefined;
      if (saved) {
        mode.current = saved.mode;
        reservedTurn.current = saved.reservedTurn;
        seenSeq.current = saved.seq;
        if (saved.mode !== 'latest') pendingTop.current = saved.top;
      }
      restored.current = true;
    }
    const turn = latestTurnStart(events);
    const direct = turn?.requestId !== undefined && turn.requestId === expectedRequest.current;
    const previousSeq = seenSeq.current;
    latestTurn.current = turn;
    seenSeq.current = events.at(-1)?.seq ?? (emptySession ? 0 : previousSeq);
    if (direct) expectedRequest.current = null;
    // 首屏和补齐旧历史沿用当前阅读位置；后台启动下一轮只带走正在跟随的视口。
    if (turn && (direct || (previousSeq !== undefined && turn.seq > previousSeq))) {
      reservedTurn.current = undefined;
      if (direct || mode.current !== 'manual') {
        reservedTurn.current = turn.id;
        mode.current = 'turn';
      }
    }
    syncViewport();
  }, [enabled, emptySession, events, sessionKey, syncViewport]);

  useLayoutEffect(() => {
    const viewport = scroll.current;
    const content = viewport?.firstElementChild;
    if (!viewport || !content) return;
    const observer = new ResizeObserver(syncViewport);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [enabled, syncViewport]);

  function pauseFollowing() {
    mode.current = 'manual';
    expectedRequest.current = null;
  }

  function onScroll() {
    const viewport = scroll.current;
    if (!viewport?.clientHeight) return;
    const top = viewport.scrollTop;
    // 程序滚动的事件随后到达；已记录的位置不能当成用户滚动来解除轮次定位。
    if (top !== lastTop.current) {
      const movedDown = top > lastTop.current;
      lastTop.current = top;
      pauseFollowing();
      if (movedDown && viewport.scrollHeight - top - viewport.clientHeight <= 1)
        mode.current = 'latest';
    }
    updateLatestButton(viewport);
    reportCurrentTurn(viewport);
  }

  function expectTurn(requestId: string) {
    // 在发送前记住身份，使 SSE 先于 HTTP 回执时也能定位到自己的轮次。
    expectedRequest.current = requestId;
    const turn = latestTurn.current;
    if (turn?.requestId === requestId) {
      expectedRequest.current = null;
      reservedTurn.current = turn.id;
      mode.current = 'turn';
      syncViewport();
    }
  }

  function forgetExpectedTurn(requestId: string) {
    if (expectedRequest.current === requestId) expectedRequest.current = null;
  }

  function jumpToHistory(turnId: string) {
    pauseFollowing();
    const viewport = scroll.current;
    if (!viewport?.clientHeight) return false;
    const target = inViewport(viewport, `turn-${turnId}`);
    if (!target) return false;
    viewport.scrollTop = alignedTop(viewport, target);
    lastTop.current = viewport.scrollTop;
    updateLatestButton(viewport);
    reportCurrentTurn(viewport);
    return true;
  }

  function jumpToLatest() {
    const viewport = scroll.current;
    if (!viewport?.clientHeight) return;
    const top = turnTop(viewport);
    if (top !== undefined && viewport.scrollTop < top - 1) {
      reservedTurn.current = latestTurn.current?.id;
      mode.current = 'turn';
    } else {
      mode.current = 'latest';
    }
    syncViewport();
  }

  return {
    scroll,
    awayFromLatest,
    currentTurnId,
    pauseFollowing,
    onScroll,
    expectTurn,
    forgetExpectedTurn,
    jumpToHistory,
    jumpToLatest,
  };
}
