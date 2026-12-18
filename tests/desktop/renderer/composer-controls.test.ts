// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PromptInput } from '@archer/ui';
import { ComposerControls } from '../../../apps/desktop/renderer/src/ui/workspace/ComposerControls';
import { ComposerContextUsage } from '../../../apps/desktop/renderer/src/ui/workspace/ComposerContextUsage';
import { ComposerAttachmentButton } from '../../../apps/desktop/renderer/src/ui/workspace/ComposerPrompt';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
});

async function mount(element: React.ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(element));
  return host;
}

it('点击占用指标只查看记录，选择整理按钮才发起整理', async () => {
  const compact = vi.fn();
  const host = await mount(
    createElement(ComposerContextUsage, {
      usage: { used: 2500, limit: 128000 },
      compactDisabled: false,
      onCompact: compact,
    }),
  );
  const indicator = host.querySelector('button')!;
  expect(indicator.textContent).toBe('上下文 2%');
  await act(async () => indicator.click());
  const popover = document.querySelector('[role="dialog"]')!;
  expect(popover.textContent).toContain('最近一次有用量记录的推理');
  expect(popover.textContent).toContain('2,500 / 128,000 输入 Token');
  expect(compact).not.toHaveBeenCalled();
  const action = popover.querySelector('button')!;
  await act(async () => action.click());
  expect(compact).toHaveBeenCalledTimes(1);
  expect(indicator.getAttribute('aria-expanded')).toBe('false');
});

it('无法整理时仍可查看上下文，缺少计量时明确显示暂无记录', async () => {
  const compact = vi.fn();
  const host = await mount(
    createElement(ComposerContextUsage, {
      compactDisabled: true,
      onCompact: compact,
    }),
  );
  expect(host.querySelector('button')?.textContent).toBe('上下文');
  await act(async () => host.querySelector('button')!.click());
  const popover = document.querySelector('[role="dialog"]')!;
  expect(popover.textContent).toContain('暂无用量记录');
  const action = popover.querySelector('button')!;
  expect(action.disabled).toBe(true);
  await act(async () => action.click());
  expect(compact).not.toHaveBeenCalled();
});

it('回形针打开已有附件选择器，不提交消息', async () => {
  const submit = vi.fn();
  const host = await mount(
    createElement(PromptInput, {
      accept: 'image/png,text/plain',
      onSubmit: submit,
      children: createElement(ComposerAttachmentButton, { disabled: false }),
    }),
  );
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const open = vi.spyOn(picker, 'click').mockImplementation(() => undefined);
  const button = host.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!;
  expect(button.type).toBe('button');
  await act(async () => button.click());
  expect(open).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('免逐条确认先关菜单再开确认框，展示服务声明的沙箱边界', async () => {
  const change = vi.fn();
  const queryClient = new QueryClient();
  queryClient.setQueryData(['model-settings'], { models: [] });
  queryClient.setQueryData(['health'], { ok: true, version: 'test', shellSandbox: 'os' });
  const target = {
    turnId: 'turn-1',
    expectedRevision: 3,
    pendingEffectId: 'command-1',
    approveCurrentCommand: true,
  };
  const host = await mount(
    createElement(QueryClientProvider, {
      client: queryClient,
      children: createElement(ComposerControls, {
        commandMode: 'ask',
        authorizationTarget: target,
        onCommandModeChange: change,
      }),
    }),
  );
  const trigger = host.querySelector<HTMLButtonElement>('.command-picker')!;
  async function chooseUnrestricted() {
    await act(async () => trigger.click());
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(
      'macOS Shell 沙箱已启用',
    );
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute('aria-checked')).toBe('true');
    await act(async () => rows[2]!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(dialog.textContent).toContain('同时授权当前等待确认的命令');
    expect(dialog.textContent).toContain('Shell 沙箱继续生效');
    expect(change).not.toHaveBeenCalled();
    return dialog;
  }
  const dialog = await chooseUnrestricted();
  const cancel = [...dialog.querySelectorAll('button')].find(
    (button) => button.textContent === '取消',
  )!;
  await vi.waitFor(() => expect(document.activeElement).toBe(cancel));
  await act(async () => cancel.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(change).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

  const reopened = await chooseUnrestricted();
  const confirm = [...reopened.querySelectorAll('button')].find(
    (button) => button.textContent === '启用并授权当前命令',
  )!;
  await act(async () => confirm.click());
  expect(change).toHaveBeenCalledExactlyOnceWith('full', target);
});
