// @vitest-environment jsdom
/** 模型服务添加流程：一个入口选择内置目录或自定义连接，内置服务只要求 API Key。 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AddModelServiceDialog } from '../../../apps/desktop/renderer/src/ui/settings/AddModelServiceDialog';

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

async function click(element: Element | null | undefined) {
  expect(element).not.toBeNull();
  await act(async () => (element as HTMLElement).click());
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function options() {
  return [...document.querySelectorAll<HTMLButtonElement>('.model-add-options button')];
}

function services() {
  return [...document.querySelectorAll<HTMLButtonElement>('.model-add-service')];
}

it('添加弹窗先选择内置或自定义，内置目录排除已添加服务并支持搜索', async () => {
  const select = vi.fn();
  const custom = vi.fn();
  await mount(
    createElement(AddModelServiceDialog, {
      catalog: [
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'openai', name: 'OpenAI' },
      ],
      added: new Set(['deepseek']),
      onSelectCatalog: select,
      onCreateCustom: custom,
      onClose() {},
    }),
  );

  expect(options().map((button) => button.textContent)).toEqual([
    '内置服务使用内置模型目录，协议与 API 地址无需填写。',
    '自定义服务自行填写协议、API 地址与模型 ID，可选择服务端的密钥环境变量。',
  ]);

  // 内置目录：已添加的 DeepSeek 不重复出现，搜索按名称与标识过滤。
  await click(options()[0]);
  expect(services().map((button) => button.textContent)).toEqual(['OpenAIopenai']);
  const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索内置服务"]')!;
  expect(document.activeElement).toBe(search);
  await type(search, 'deep');
  expect(services()).toHaveLength(0);
  expect(document.querySelector('[role="status"]')?.textContent).toContain('没有匹配的内置服务');
  await type(search, 'open');
  await click(services()[0]);
  expect(select).toHaveBeenCalledWith({ id: 'openai', name: 'OpenAI' });
  expect(custom).not.toHaveBeenCalled();

  // 返回选择方式后可以改走自定义，两条路径互不影响。
  await click(document.querySelector('.model-add-back'));
  expect(document.activeElement).toBe(options()[0]);
  await click(options()[1]);
  expect(custom).toHaveBeenCalledTimes(1);
});

it('内置服务选择后直接进入详情，首屏只配置 API Key，其余连接项收进高级设置', async () => {
  Object.defineProperty(window, 'archerDesktop', {
    configurable: true,
    value: {
      serviceKey: 'desktop-local',
      hasModelKey: async () => false,
      saveModelKey: async () => undefined,
    },
  });
  const { ModelSettingsEditor } =
    await import('../../../apps/desktop/renderer/src/ui/settings/ModelSettingsEditor');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['model-settings'], {
    revision: 'r1',
    protocols: ['openai-completions'],
    catalog: [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'openai', name: 'OpenAI' },
    ],
    models: [],
    config: { providers: {} },
  });
  await mount(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ModelSettingsEditor, { onStateChange() {} }),
    ),
  );

  await click(
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('添加模型服务'),
    ),
  );
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await click(options()[0]);
  await click(services().find((button) => button.textContent?.includes('DeepSeek')));

  // 选择后弹窗关闭，草稿进入该服务详情。
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).toContain('连接设置');
  expect(document.body.textContent).toContain('API Key');
  expect(document.body.textContent).toContain('高级设置');
  const key = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(key.placeholder).toBe('粘贴模型服务的 API Key');
  expect(document.querySelector('input[placeholder="例如 my-service"]')).toBeNull();
  expect(document.querySelector('input[placeholder="https://example.test/v1"]')).toBeNull();
  expect(document.body.textContent).toContain('有未保存的修改');
  client.clear();
});

it('自定义服务保留协议、地址与模型入口，不出现内置目录专用说明', async () => {
  Object.defineProperty(window, 'archerDesktop', {
    configurable: true,
    value: {
      serviceKey: 'desktop-local',
      hasModelKey: async () => false,
      saveModelKey: async () => undefined,
    },
  });
  const { ModelSettingsEditor } =
    await import('../../../apps/desktop/renderer/src/ui/settings/ModelSettingsEditor');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['model-settings'], {
    revision: 'r1',
    protocols: ['openai-completions'],
    catalog: [{ id: 'deepseek', name: 'DeepSeek' }],
    models: [],
    config: { providers: {} },
  });
  await mount(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ModelSettingsEditor, { onStateChange() {} }),
    ),
  );

  await click(
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('添加模型服务'),
    ),
  );
  const scroll = document.querySelector<HTMLElement>('.settings-scroll')!;
  scroll.scrollTop = 400;
  await click(options()[1]);
  expect(scroll.scrollTop).toBe(0);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('input[placeholder="例如 my-service"]')).not.toBeNull();
  expect(document.querySelector('input[placeholder="https://example.test/v1"]')).not.toBeNull();
  expect(document.body.textContent).toContain('添加模型');
  expect(document.body.textContent).not.toContain('协议与 API 地址由内置目录提供');
  client.clear();
});

it('目录全部添加后明确说明原因，仍可返回选择自定义服务', async () => {
  const custom = vi.fn();
  await mount(
    createElement(AddModelServiceDialog, {
      catalog: [{ id: 'openai', name: 'OpenAI' }],
      added: new Set(['openai']),
      onSelectCatalog() {},
      onCreateCustom: custom,
      onClose() {},
    }),
  );
  await click(options()[0]);
  expect(document.querySelector('[role="status"]')?.textContent).toContain('所有内置服务均已添加');
  expect(services()).toHaveLength(0);
  await click(document.querySelector('.model-add-back'));
  await click(options()[1]);
  expect(custom).toHaveBeenCalledTimes(1);
});
