// @vitest-environment jsdom
/** 文件菜单只追加草稿，保留已有要求和其他会话输入，不触发执行。 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FileTaskMenu } from '../../../apps/desktop/renderer/src/ui/panels/FileTaskMenu';
import {
  appendSessionDraft,
  clearSessionDraft,
  useDraft,
} from '../../../apps/desktop/renderer/src/store/drafts';
import { fileTaskDraft } from '../../../apps/desktop/renderer/src/lib/file-task';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.getAnimations = () => [];

it('用户选择检查后仅向当前会话追加带来源的引用', async () => {
  const reference = { source: 'review' as const, path: '/repo/src/a.ts', turnId: 'a:t1' };
  const onTask = vi.fn((ref, intent) => appendSessionDraft('a', fileTaskDraft(ref, intent)));
  appendSessionDraft('a', '保留这个要求');
  appendSessionDraft('b', '其他会话');
  function Drafts() {
    const [current] = useDraft('agent:a');
    const [other] = useDraft('agent:b');
    return createElement(
      'div',
      null,
      createElement('output', { id: 'current' }, current),
      createElement('output', { id: 'other' }, other),
    );
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(FileTaskMenu, { reference, onFileTask: onTask }),
          createElement(Drafts),
        ),
      ),
    );
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="针对文件发起任务"]')!.click(),
    );
    const verify = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === '检查与验证',
    )!;
    expect(verify).toBeDefined();
    await act(async () => verify.click());
    expect(onTask).toHaveBeenCalledExactlyOnceWith(reference, 'verify');
    expect(host.querySelector('#current')!.textContent).toBe(
      `保留这个要求\n\n${fileTaskDraft(reference, 'verify')}`,
    );
    expect(host.querySelector('#other')!.textContent).toBe('其他会话');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearSessionDraft('a');
    clearSessionDraft('b');
  }
});
