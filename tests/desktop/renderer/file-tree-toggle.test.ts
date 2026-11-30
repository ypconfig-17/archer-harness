// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { EffectEntry } from '../../../apps/desktop/renderer/src/lib/conversation';
import { ChangesPanel } from '../../../apps/desktop/renderer/src/ui/panels/ChangesPanel';
import { WorkspaceFilesPanel } from '../../../apps/desktop/renderer/src/ui/panels/WorkspaceFilesPanel';

const inspectorStyle = document.createElement('style');
const longLine = 'longUnbrokenIdentifier'.repeat(30);
beforeAll(() => {
  inspectorStyle.textContent = readFileSync(
    resolve('apps/desktop/renderer/src/ui/panels/inspector.css'),
    'utf8',
  );
  document.head.append(inspectorStyle);
});
afterAll(() => inspectorStyle.remove());

vi.mock('../../../apps/desktop/renderer/src/hooks/use-workspace-files', () => ({
  useWorkspaceTree: () => ({
    data: {
      available: true,
      root: '/repo',
      nodes: [
        { kind: 'file', path: 'a.txt', name: 'a.txt' },
        { kind: 'file', path: 'b.txt', name: 'b.txt' },
      ],
    },
  }),
  useWorkspaceFile: (_agentId: string, path?: string) => ({
    data: path && {
      path,
      content: path === 'a.txt' ? 'alpha\nbeta\ngamma' : `first\nsecond\n${longLine}`,
    },
  }),
}));

function addedFile(path: string, after: string): EffectEntry {
  return {
    effectId: path,
    turnId: 'review',
    createdAt: 1,
    attempt: 1,
    effectType: 'CALL',
    end: {
      type: 'effect.completed',
      data: {
        effectId: path,
        effectType: 'CALL',
        result: { value: { metadata: { fileChange: { path, before: null, after } } } },
        durationMs: 1,
        finishedAt: 2,
      },
    },
  } as EffectEntry;
}

it('审阅工具栏可收起和恢复文件树，保留当前文件、阅读区与筛选词', async () => {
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
  try {
    await act(async () => {
      root.render(
        createElement(ChangesPanel, {
          entries: [addedFile('/src/a.ts', 'first'), addedFile('/src/b.ts', 'second')],
          hasEarlier: false,
        }),
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="收起文件树"]')!;
    const treeId = toggle.getAttribute('aria-controls')!;
    expect(toggle.getAttribute('aria-label')).toBe('收起文件树');
    expect(document.getElementById(treeId)?.getAttribute('aria-label')).toBe('修改文件导航');
    const outline = document.getElementById(treeId)!;
    expect(container.querySelector('.changes-reader')?.compareDocumentPosition(outline)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[title="/src/b.ts"]')!.click(),
    );
    const reader = container.querySelector<HTMLElement>('.changes-reader')!;
    expect(getComputedStyle(reader).overflowX).toBe('hidden');
    expect(getComputedStyle(reader).overflowY).toBe('auto');
    expect(getComputedStyle(reader.parentElement!).overflow).toBe('hidden');
    const search = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        search,
        'b.ts',
      );
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('button[title="/src/a.ts"]')).toBeNull();

    await act(async () => {
      toggle.focus();
      toggle.click();
    });
    expect(toggle.getAttribute('aria-label')).toBe('展开文件树');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(treeId)).toBeNull();
    expect(container.querySelector('.changes-reader')).toBe(reader);
    expect(container.querySelector('.changes-breadcrumb [aria-current]')?.textContent).toBe('b.ts');
    expect(document.activeElement).toBe(toggle);

    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(treeId)).not.toBeNull();
    expect(container.querySelector('button[title="/src/b.ts"]')?.getAttribute('aria-current')).toBe(
      'page',
    );
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')?.value,
    ).toBe('b.ts');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('直接打开源码默认专注阅读，行范围只跟随发起定位的文件', async () => {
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
  try {
    const render = (initialFile?: { path: string; startLine: number; endLine: number }) =>
      act(async () =>
        root.render(createElement(WorkspaceFilesPanel, { agentId: 'agent', initialFile })),
      );
    const highlighted = () =>
      Array.from(
        container.querySelectorAll('[data-slot="code-block-line"][data-variant="highlighted"]'),
        (line) => line.textContent,
      );

    await render({ path: '/repo/a.txt', startLine: 1, endLine: 2 });
    expect(container.querySelector('.changes-outline')).toBeNull();
    expect(
      container.querySelector('.changes-toolbar [data-slot="code-block-copy-button"]'),
    ).not.toBeNull();
    expect(container.querySelector('.workspace-source-reader > pre')).not.toBeNull();
    expect(container.querySelector('[data-slot="code-block-header"]')).toBeNull();
    expect(highlighted()).toEqual(['alpha', 'beta']);

    const expand = container.querySelector<HTMLButtonElement>('button[aria-label="展开文件树"]')!;
    await act(async () => expand.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[title="b.txt"]')!.click(),
    );
    expect(highlighted()).toEqual([]);
    expect(container.querySelector('.changes-breadcrumb [aria-current]')?.textContent).toBe(
      'b.txt',
    );

    // JSDOM 无排版尺寸，注入已布局的行位置来验证滚动只作用于源码视口。
    const viewport = container.querySelector<HTMLElement>('.workspace-source-reader > pre')!;
    const viewportStyle = getComputedStyle(viewport);
    expect(viewportStyle.width).toBe('100%');
    expect(viewportStyle.overflowX).toBe('hidden');
    expect(viewportStyle.overflowY).toBe('auto');
    expect(viewportStyle.whiteSpace).toBe('pre-wrap');
    expect(viewportStyle.overflowWrap).toBe('anywhere');
    expect(viewport.dataset.wrap).toBe('true');
    const secondLine = viewport.querySelectorAll('[data-slot="code-block-line"]')[1]!;
    Object.defineProperty(viewport, 'clientHeight', { value: 60 });
    Object.defineProperties(secondLine, { offsetTop: { value: 80 }, offsetHeight: { value: 20 } });
    await render({ path: '/repo/b.txt', startLine: 2, endLine: 50 });
    expect(highlighted()).toEqual(['second', longLine]);
    expect(viewport.scrollTop).toBe(60);
    await act(async () => root.render(null));
    await render();
    expect(container.querySelector('button[aria-label="收起文件树"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
