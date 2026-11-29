import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isReferenceConfig } from '../../apps/desktop/renderer/src/ui/ai-ui/playground/reference/protocol';
import { ArcherSpecimen } from '../../apps/desktop/renderer/src/ui/ai-ui/playground/reference/ArcherSpecimen';

describe('官方对照样板的主题边界', () => {
  it('官方样板只切换已知明暗和演示状态', () => {
    const config = {
      type: 'archer-reference-config',
      appearance: 'dark',
      state: 'running',
    };
    expect(isReferenceConfig(config)).toBe(true);
    expect(isReferenceConfig({ ...config, state: 'invented' })).toBe(false);
    expect(isReferenceConfig({ ...config, appearance: 'invented' })).toBe(false);
    expect(isReferenceConfig(null)).toBe(false);
  });

  it('Archer 样板实际渲染桌面搜索组件，并同步演示状态', () => {
    const running = renderToStaticMarkup(createElement(ArcherSpecimen, { state: 'running' }));
    const completed = renderToStaticMarkup(createElement(ArcherSpecimen, { state: 'completed' }));
    expect(running).toContain('data-variant="search"');
    expect(running).toContain('aria-label="搜索会话"');
    expect(running).not.toContain('Message · 最终答复');
    expect(completed).toContain('Message · 最终答复');
  });
});
