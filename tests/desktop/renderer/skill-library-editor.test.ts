// @vitest-environment jsdom
/** 技能保存与声明发布分开反馈，刷新重试不能再次创建技能文件。 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { SkillLibraryEditor } from '../../../apps/desktop/renderer/src/ui/settings/SkillLibraryEditor';
import { client } from '../../../apps/desktop/renderer/src/lib/api';

vi.mock('../../../apps/desktop/renderer/src/lib/api', () => ({
  client: { addSkill: vi.fn(), refreshSkills: vi.fn() },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let queries: QueryClient;
afterEach(async () => {
  await act(async () => root?.unmount());
  queries?.clear();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

async function submit() {
  queries = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  queries.setQueryData(['providers'], []);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queries },
        createElement(SkillLibraryEditor, { mode: 'import', onBack: vi.fn() }),
      ),
    ),
  );
  await act(async () => {
    host
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  return host;
}

it('发布成功明确立即可用，并使能力来源缓存失效', async () => {
  vi.mocked(client.addSkill).mockResolvedValue({
    name: 'review',
    path: '/skills/review',
    activation: 'active',
  });
  const host = await submit();
  expect(host.textContent).toContain('已保存 · 已生效');
  expect(host.textContent).toContain('无需重启');
  expect(queries.getQueryState(['providers'])?.isInvalidated).toBe(true);
});

it('发布失败展示保存路径和错误，重试只调用刷新接口', async () => {
  vi.mocked(client.addSkill).mockResolvedValue({
    name: 'review',
    path: '/skills/review',
    activation: 'refresh-failed',
    error: '候选无效',
  });
  vi.mocked(client.refreshSkills).mockResolvedValue({ activation: 'active' });
  const host = await submit();
  expect(host.textContent).toContain('已保存 · 尚未生效');
  expect(host.textContent).toContain('/skills/review');
  expect(host.textContent).toContain('候选无效');
  await act(async () =>
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === '重试加载技能')!
      .click(),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(client.addSkill).toHaveBeenCalledTimes(1);
  expect(client.refreshSkills).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('已保存 · 已生效');
});
