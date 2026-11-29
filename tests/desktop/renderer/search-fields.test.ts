/** 桌面搜索使用同一个输入组边界，快捷键仍能找到侧栏输入。 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const ui = new URL('../../../apps/desktop/renderer/src/ui/', import.meta.url);
const theme = new URL('../../../packages/ui/src/theme/shadcn.css', import.meta.url);

it('共享搜索保留透明表面与单层聚焦描边', () => {
  const css = readFileSync(theme, 'utf8');
  const focus = css.match(
    /\.cn-input-group\[data-variant="search"\]:focus-within \{([^}]*)\}/,
  )?.[1];
  expect(focus).toContain('border-color: var(--accent)');
  expect(focus).toContain('box-shadow: none');
  expect(css).toMatch(/\.cn-input-group\[data-variant="search"\] \{[^}]*background: transparent/);
  expect(css).toMatch(/\[data-variant="search"\] > input:focus-visible \{[^}]*box-shadow: none/);
});

it('各页面复用密集搜索组件，侧栏仍提供快捷键定位入口', () => {
  const pages = [
    'navigation/Sidebar.tsx',
    'navigation/ProjectManager.tsx',
    'navigation/SessionManager.tsx',
    'panels/ChangesPanel.tsx',
    'panels/WorkspaceGitPanel.tsx',
    'panels/EventPanel.tsx',
    'panels/ContextPanel.tsx',
    'settings/ProviderBrowser.tsx',
    'settings/Settings.tsx',
  ];
  for (const page of pages) {
    expect(readFileSync(new URL(page, ui), 'utf8'), page).toContain('<SearchInput');
  }
  expect(readFileSync(new URL('navigation/Sidebar.tsx', ui), 'utf8')).toMatch(
    /<SearchInput\s+className="search"/,
  );
});
