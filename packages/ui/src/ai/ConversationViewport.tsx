import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../primitives/Icon.js';
import { ScrollArea } from '../primitives/ScrollArea.js';
import { Button } from '../primitives/Surface.js';

/** 仅底部阅读跟随尺寸与流式内容变化；向前加载历史时用高度差保留阅读位置。 */
export function ConversationViewport({
  children,
  historyKey,
}: {
  children: ReactNode;
  historyKey?: string;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previous = useRef({ key: historyKey, height: 0 });
  const raf = useRef<number | undefined>(undefined);
  const [away, setAway] = useState(false);

  const stickToBottom = useCallback(() => {
    const node = viewport.current;
    if (!node || !following.current) return;
    node.scrollTop = node.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    const node = viewport.current;
    const body = content.current;
    if (!node || !body) return;

    const scheduleStick = () => {
      if (raf.current !== undefined) cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(() => {
        raf.current = undefined;
        stickToBottom();
      });
    };

    const update = () => {
      const height = node.scrollHeight;
      if (following.current) {
        stickToBottom();
      } else if (previous.current.key !== historyKey) {
        node.scrollTop += height - previous.current.height;
      }
      previous.current = { key: historyKey, height };
    };

    update();
    const resizeObserver = new ResizeObserver(() => {
      previous.current = { key: historyKey, height: node.scrollHeight };
      scheduleStick();
    });
    const mutationObserver = new MutationObserver(() => {
      scheduleStick();
    });
    resizeObserver.observe(body);
    mutationObserver.observe(body, { childList: true, subtree: true, characterData: true });
    return () => {
      if (raf.current !== undefined) cancelAnimationFrame(raf.current);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [historyKey, stickToBottom]);

  return (
    <div className="archer-viewport-shell">
      <ScrollArea
        className="archer-conversation-scroll"
        viewportProps={{
          ref: viewport,
          className: 'archer-viewport',
          tabIndex: 0,
          'aria-label': '对话记录',
          onWheel: (event) => {
            if (event.deltaY < 0) following.current = false;
          },
          onScroll: (event) => {
            const node = event.currentTarget;
            const near = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
            following.current = near;
            setAway(!near);
          },
        }}
      >
        <div ref={content}>{children}</div>
      </ScrollArea>
      {away && (
        <Button
          variant="secondary"
          className="archer-jump-latest"
          onClick={() => {
            following.current = true;
            const node = viewport.current;
            if (node) {
              if (typeof node.scrollTo === 'function') {
                node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
              } else {
                node.scrollTop = node.scrollHeight;
              }
            }
            setAway(false);
          }}
        >
          <Icon name="arrow-down" size="sm" />
          回到最新
        </Button>
      )}
    </div>
  );
}
