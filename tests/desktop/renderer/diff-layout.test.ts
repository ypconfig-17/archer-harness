// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HistoricalDiff } from '../../../packages/ui/src/renderers/HistoricalDiff';

it('审阅差异固定单列，超长内容与未知旧侧都用实际渲染器折行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const longLine = 'unbrokenIdentifier'.repeat(30);
  try {
    const render = async (before?: string, presentation: 'card' | 'file' = 'file') => {
      await act(async () => {
        root.render(createElement(HistoricalDiff, { before, after: longLine, presentation }));
      });
      return container.querySelector('diffs-container')?.shadowRoot;
    };

    const diff = await render('original');
    const rows = diff?.querySelector('pre[data-diff]');
    expect(rows?.getAttribute('data-diff-type')).toBe('single');
    expect(rows?.getAttribute('data-overflow')).toBe('wrap');
    expect(rows?.getAttribute('data-indicators')).toBe('classic');
    expect(rows?.querySelector('[data-line-type="change-deletion"][data-line]')?.textContent).toBe(
      'original',
    );
    expect(rows?.querySelector('[data-line-type="change-addition"][data-line]')?.textContent).toBe(
      longLine,
    );
    expect(container.querySelector('button')).toBeNull();

    const file = await render(undefined, 'card');
    const source = file?.querySelector('pre[data-file]');
    expect(source?.getAttribute('data-overflow')).toBe('wrap');
    expect(source?.querySelectorAll('[data-line]')).toHaveLength(1);
    expect(source?.querySelector('[data-line]')?.textContent).toBe(longLine);
    expect(container.querySelector('[data-slot="code-block-copy-button"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="差异布局"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
