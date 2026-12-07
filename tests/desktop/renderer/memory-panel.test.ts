// @vitest-environment jsdom
/** 记忆界面区分作用域，未知保存、修订与遗忘不自动重试，显式重试复用原标识与载荷。 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryPanel } from '../../../apps/desktop/renderer/src/ui/panels/MemoryPanel';
import { ApiError } from '@archer/client';
import { client } from '../../../apps/desktop/renderer/src/lib/api';

vi.mock('../../../apps/desktop/renderer/src/lib/api', () => ({
  client: {
    recallMemory: vi.fn(),
    readMemory: vi.fn(),
    rememberMemory: vi.fn(),
    reviseMemory: vi.fn(),
    forgetMemory: vi.fn(),
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
// JSDOM 不提供动画查询；仅补齐公共 ScrollArea 所需接口，不代替布局验收。
Element.prototype.getAnimations = () => [];
let root: Root | undefined;
let queries: QueryClient;
afterEach(async () => {
  await act(async () => root?.unmount());
  queries?.clear();
  document.body.replaceChildren();
  vi.resetAllMocks();
});
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
async function mount(workspace?: string) {
  vi.mocked(client.recallMemory).mockResolvedValue({
    namespace: 'test',
    query: '',
    matches: [],
    total: 0,
    truncated: false,
  });
  queries = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queries },
        createElement(MemoryPanel, { agentId: 'a', workspace }),
      ),
    ),
  );
  await flush();
  return host;
}
async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === text,
  )!;
  expect(button).toBeDefined();
  await act(async () => button.click());
  await flush();
}
it('无工作区不显示项目选项，保存后刷新列表并读取真实来源', async () => {
  vi.mocked(client.rememberMemory).mockImplementation(async (_agent, _scope, input) => ({
    namespace: 'test',
    created: true,
    trace: {
      kind: 'semantic',
      pinned: false,
      tags: [],
      ...input,
      seq: 1,
      version: 1,
      validity: 'valid',
      retention: 'active',
      origins: [{ type: 'agent', agentId: 'a' }],
      recallHistory: { count: 0 },
      createdAt: 1,
      updatedAt: 1,
    },
  }));
  vi.mocked(client.readMemory).mockResolvedValue({
    namespace: 'test',
    trace: {
      id: 'new',
      kind: 'semantic',
      pinned: false,
      content: '记住偏好',
      tags: [],
      origins: [{ type: 'agent', agentId: 'a' }],
      validity: 'valid',
      retention: 'active',
      recallHistory: { count: 0 },
      createdAt: 1,
      updatedAt: 1,
      seq: 1,
      version: 1,
    },
  });
  const host = await mount();
  expect(host.textContent).toContain('项目记忆不可用');
  expect(
    [...host.querySelectorAll('button')].some((button) => button.textContent === '当前项目'),
  ).toBe(false);
  await click('保存新记忆');
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      '记住偏好',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    host
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  await flush();
  expect(client.rememberMemory).toHaveBeenCalledWith(
    'a',
    'personal',
    expect.objectContaining({ content: '记住偏好' }),
  );
  expect(host.textContent).toContain('agent:a');
});
it('切换项目只检索项目作用域，保存失败后不自动重试，人工重试复用同一 id', async () => {
  vi.mocked(client.rememberMemory).mockRejectedValue(new Error('连接中断'));
  const host = await mount('/repo');
  await click('当前项目');
  expect(client.recallMemory).toHaveBeenLastCalledWith('a', 'project', '');
  await click('保存新记忆');
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      '项目规则',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = async () => {
    await act(async () =>
      host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    await flush();
  };
  await submit();
  expect(client.rememberMemory).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('不代表未保存');
  expect(textarea.disabled).toBe(true);
  await submit();
  const calls = vi.mocked(client.rememberMemory).mock.calls;
  expect(calls[1]).toEqual(calls[0]);
});

it('明确校验拒绝后保留正文并允许修正，不显示无法执行的核对操作', async () => {
  vi.mocked(client.rememberMemory).mockRejectedValue(
    new ApiError('内容超限', 400, 'INVALID_ARGUMENT'),
  );
  const host = await mount();
  await click('保存新记忆');
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      '原文保留',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    host
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  await flush();
  expect(textarea.value).toBe('原文保留');
  expect(textarea.disabled).toBe(false);
  expect(host.textContent).toContain('请修正内容');
  expect(host.textContent).not.toContain('检查保存结果');
});

it('支持类型筛选、显示已失效开关，以及在详情区修订与遗忘并复用 operationId', async () => {
  const host = await mount();
  const filterSelect = host.querySelector('select[aria-label="按类型筛选"]') as HTMLSelectElement;
  await act(async () => {
    filterSelect.value = 'procedural';
    filterSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
  expect(client.recallMemory).toHaveBeenLastCalledWith('a', 'personal', '', { kind: 'procedural' });

  const toggle = host.querySelector('[aria-label="显示已失效记忆"]') as HTMLElement;
  await act(async () => toggle.click());
  await flush();
  expect(client.recallMemory).toHaveBeenLastCalledWith('a', 'personal', '', {
    kind: 'procedural',
    includeInvalidated: true,
  });

  // 加载一条详情并测试修订与遗忘。
  vi.mocked(client.recallMemory).mockResolvedValue({
    namespace: 'test',
    query: '',
    matches: [
      {
        id: 'dec-1',
        version: 1,
        kind: 'semantic',
        key: 'auth.strategy',
        pinned: true,
        validity: 'valid',
        retention: 'active',
        excerpt: '采用 JWT',
        tags: ['auth'],
        origins: [{ type: 'agent', agentId: 'a' }],
        recallHistory: { count: 2 },
        createdAt: 1,
        updatedAt: 1,
        score: 0,
      },
    ],
    total: 1,
    truncated: false,
  });
  vi.mocked(client.readMemory).mockResolvedValue({
    namespace: 'test',
    trace: {
      id: 'dec-1',
      seq: 1,
      version: 1,
      kind: 'semantic',
      key: 'auth.strategy',
      pinned: true,
      content: '采用 JWT',
      tags: ['auth'],
      origins: [{ type: 'agent', agentId: 'a' }],
      validity: 'valid',
      retention: 'active',
      recallHistory: { count: 2 },
      createdAt: 1,
      updatedAt: 1,
    },
  });
  await click('刷新');
  const row = [...host.querySelectorAll('.memory-list button')][0] as HTMLButtonElement;
  await act(async () => row.click());
  await flush();
  expect(host.querySelector('.memory-list')).toBeNull();
  expect(host.querySelector('[aria-label="回忆记忆"]')).toBeNull();
  expect(host.querySelector('.memory-text')?.textContent).toBe('采用 JWT');
  await click('返回列表');
  expect(host.querySelector('.memory-list')).not.toBeNull();
  await act(async () => (host.querySelector('.memory-list button') as HTMLButtonElement).click());
  await flush();
  expect(host.textContent).toContain('主题键：auth.strategy');
  expect(host.textContent).toContain('已回忆 2 次');

  // 点击修订记忆并模拟失败后重试，验证复用同一个 operationId。
  await click('修订记忆');
  vi.mocked(client.reviseMemory)
    .mockRejectedValueOnce(new Error('网络抖动'))
    .mockResolvedValueOnce({
      namespace: 'test',
      applied: true,
      trace: {
        id: 'dec-1',
        seq: 2,
        version: 2,
        kind: 'semantic',
        key: 'auth.strategy',
        pinned: true,
        content: '采用 Session',
        tags: ['auth'],
        origins: [{ type: 'agent', agentId: 'a' }],
        validity: 'valid',
        retention: 'active',
        recallHistory: { count: 2 },
        createdAt: 1,
        updatedAt: 2,
      },
    });
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      '采用 Session',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = async () => {
    await act(async () =>
      host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    await flush();
  };
  await submit();
  expect(host.textContent).toContain('不代表未保存');
  await submit();
  const reviseCalls = vi.mocked(client.reviseMemory).mock.calls;
  expect(reviseCalls).toHaveLength(2);
  expect(reviseCalls[1]).toEqual(reviseCalls[0]);

  // 遗忘处理。
  await click('遗忘处理');
  vi.mocked(client.forgetMemory).mockResolvedValue({
    namespace: 'test',
    applied: true,
    trace: {
      id: 'dec-1',
      seq: 3,
      version: 3,
      kind: 'semantic',
      pinned: true,
      content: '采用 Session',
      tags: ['auth'],
      origins: [{ type: 'agent', agentId: 'a' }],
      validity: 'invalidated',
      retention: 'active',
      recallHistory: { count: 2 },
      createdAt: 1,
      updatedAt: 3,
    },
  });
  await click('确认遗忘');
  expect(client.forgetMemory).toHaveBeenCalledWith(
    'a',
    'personal',
    'dec-1',
    expect.objectContaining({
      expectedVersion: 2,
      mode: 'invalidate',
      operationId: expect.any(String),
    }),
  );
});
