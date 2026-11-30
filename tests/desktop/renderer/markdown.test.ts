import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FinalAnswer } from '../../../apps/desktop/renderer/src/ui/ai-ui/conversation/Content';
import { Markdown } from '../../../apps/desktop/renderer/src/ui/primitives/Markdown';

function render(markdown: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text: markdown }));
}

describe('Agent Markdown 回复', () => {
  it('GFM：标题、任务列表、表格、脚注与围栏代码使用官方结构', () => {
    const html = render(
      [
        '# 标题',
        '',
        '- [x] 已完成',
        '- [ ] 未完成',
        '',
        '| 名称 | 状态 |',
        '| --- | ---: |',
        '| Archer | ok |',
        '',
        '```ts',
        'const answer = 42;',
        '```',
        '',
        '脚注[^1]',
        '',
        '[^1]: 说明',
      ].join('\n'),
    );

    expect(html).toContain('<h1');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('checked=""');
    expect(html).toContain('<table');
    expect(html).toContain('text-align:right');
    expect(html).toContain('data-streamdown="code-block"');
    expect(html).toContain('>ts<');
    expect(html).toContain('const answer = 42;');
    expect(html).toContain('data-footnotes');
  });

  it('最终答复的纯文字、表格和代码块保留独立的阅读元素与代码操作', () => {
    const text = [
      '阅读说明。',
      '',
      '| 名称 | 结果 |',
      '| --- | --- |',
      '| 日志 | 已记录 |',
      '',
      '```',
      '处理完成',
      '```',
      '',
      '```text',
      '开始处理',
      '处理完成',
      '```',
    ].join('\n');
    const html = renderToStaticMarkup(createElement(FinalAnswer, { text }));
    const { document } = new JSDOM(html).window;
    const answer = document.querySelector('[aria-label="最终答复"] .archer-markdown-typeset');
    const blocks = answer?.querySelectorAll(':scope > [data-streamdown="code-block"]');

    expect(answer?.querySelector(':scope > p')?.textContent).toBe('阅读说明。');
    expect(answer?.querySelector(':scope > [data-streamdown="table-wrapper"] table')).toBeTruthy();
    expect(blocks).toHaveLength(2);
    expect(
      blocks?.[0]?.querySelectorAll('[data-streamdown="code-block-body"] code > span'),
    ).toHaveLength(1);
    expect(
      blocks?.[1]?.querySelectorAll('[data-streamdown="code-block-body"] code > span'),
    ).toHaveLength(2);
    expect(
      blocks?.[0]?.querySelectorAll('[data-streamdown="code-block-actions"] button'),
    ).toHaveLength(2);
  });

  it('数学公式交给 KaTeX，原始 HTML 只作为字面文本出现', () => {
    const html = render('公式 $E = mc^2$。\n\n<script>alert(1)</script>');

    expect(html).toContain('class="katex"');
    expect(html).not.toContain('<script>');
    // 原始 HTML 不进入可执行节点：脚本标签转义后原样可见。
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('链接只允许 HTTP(S)，图片只允许 HTTPS 且等待用户主动加载', () => {
    const html = render(
      [
        '[官网](https://example.com)',
        '[坏链接](javascript:alert(1))',
        '![示例](https://example.com/a.png)',
        '![http 图片](http://example.com/b.png)',
      ].join(' '),
    );

    expect(html).toContain('href="https://example.com/"');
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain('加载图片');
    expect(html).not.toContain('<img');
    expect(html).toContain('图片地址不可用');
  });

  it('只有正式答复中的合法工作区引用显示下载按钮', () => {
    const onDownloadFile = vi.fn(async () => new Blob());
    const text = [
      '[下载 PPT](workspace:/成果/演示%20稿.pptx)',
      '[越界](workspace:/成果/%2e%2e/secret.txt)',
      '[编码分隔符](workspace:/成果%2fsecret.txt)',
      '![图片引用](workspace:/成果/预览.png)',
      '[官网](https://example.com)',
      '`[代码示例](workspace:/成果/示例.md)`',
    ].join('\n\n');
    const html = renderToStaticMarkup(createElement(FinalAnswer, { text, onDownloadFile }));
    const { document } = new JSDOM(html).window;

    expect(document.querySelector('button[title="成果/演示 稿.pptx"]')?.textContent).toBe(
      '下载 PPT',
    );
    expect(
      Array.from(document.querySelectorAll('button[title]'), (button) => button.textContent),
    ).toEqual(['下载 PPT']);
    expect(html).not.toMatch(/(?:href|src)="workspace:/);
    expect(html).toContain('href="https://example.com/"');
    expect(onDownloadFile).not.toHaveBeenCalled();
    expect(render(text)).not.toContain('title="成果/演示 稿.pptx"');
    const live = renderToStaticMarkup(
      createElement(Markdown, { text, streaming: true, onDownloadFile }),
    );
    expect(live).not.toContain('title="成果/演示 稿.pptx"');
  });

  it('正式答复内带目录的行内成品路径可下载，文件名和其他代码保持原样', () => {
    const path = '生物制药PPT/生物制药_一页纸速览.pptx';
    const text = [
      `单页版已生成：\`${path}\`。`,
      '交付另一个文件 `./统计 表.xlsx`。',
      '变更与校验：`build_one_pager.py`、`src/report.py`、`生物制药_一页纸速览.pptx`。',
      '工作区外 `../报告.pptx`、`/tmp/报告.pptx`，网页 `https://example.com/报告.pptx`。',
      '[`成果/外部参考.pptx`](https://example.com/)',
      '```text\n成果/代码示例.pptx\n```',
    ].join('\n\n');
    const onDownloadFile = vi.fn(async () => new Blob());
    const html = renderToStaticMarkup(createElement(FinalAnswer, { text, onDownloadFile }));
    const { document } = new JSDOM(html).window;
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title]'));
    expect(
      buttons
        .filter((button) => button.textContent?.endsWith('.pptx'))
        .map((button) => button.title),
    ).toEqual([path]);
    expect(document.querySelector('button[title="统计 表.xlsx"]')?.textContent).toBe(
      './统计 表.xlsx',
    );
    expect(document.querySelector('a[href="https://example.com/"] code')?.textContent).toBe(
      '成果/外部参考.pptx',
    );
    expect(render(text)).not.toContain(`title="${path}"`);
    expect(onDownloadFile).not.toHaveBeenCalled();
  });

  it('保留旧式反斜杠公式定界符', () => {
    const html = render('行内 \\(a+b\\) 与块级：\n\n\\[c+d\\]');

    expect(html).toContain('class="katex"');
    expect(html).toContain('katex-display');
    expect(html).not.toContain('(a+b)');
  });

  it('代码里的反斜杠定界符保持原样，不改写成公式', () => {
    const html = render('行内代码 `\\(a+b\\)`\n\n```\n\\(c+d\\)\n```');

    expect(html).not.toContain('class="katex"');
    expect(html).toContain('\\(a+b\\)');
    expect(html).toContain('\\(c+d\\)');
  });

  it('未闭合的围栏代码与公式不吞掉后续正文', () => {
    const html = render('```ts\nconst a = 1');

    expect(html).toContain('data-streamdown="code-block"');
    expect(html).toContain('const a = 1');
    expect(render('未闭合公式 $x + y')).toContain('$x + y');
  });

  it('Mermaid 围栏交给图表渲染器，不降级成普通代码块', () => {
    const html = render('```mermaid\nflowchart LR\nA --> B\n```');

    expect(html).not.toContain('<pre');
    expect(html).toContain('animate-spin');
  });

  it('CJK 加粗连标点一起显示为强调', () => {
    const html = render('**中文，标点。**普通');

    expect(html).toContain('font-semibold');
    expect(html).toContain('>中文，标点。</span>普通');
  });
});
