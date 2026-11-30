// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArcherClient } from '@archer/client';
import { FinalAnswer } from '../../../apps/desktop/renderer/src/ui/ai-ui/conversation/Content';

it('点击交付入口才读取文件，区分接口缺失和文件缺失，重试成功后用原名保存', async () => {
  const path = '成果/演示 稿.pptx';
  const content = '原始内容';
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl
    .mockResolvedValueOnce(Response.json({ error: 'Not Found', statusCode: 404 }, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ error: '文件已删除', code: 'NOT_FOUND' }, { status: 404 }),
    )
    .mockResolvedValueOnce(new Response(content));
  const client = new ArcherClient({ baseUrl: 'http://archer.test', fetchImpl });
  const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:archer-test');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const saved: string[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(FinalAnswer, {
          text: '单页版已生成：`成果/演示 稿.pptx`。',
          onDownloadFile: (file) => client.downloadWorkspaceFile('test-agent', file),
        }),
      ),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    const button = host.querySelector<HTMLButtonElement>('button[title="成果/演示 稿.pptx"]')!;
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('下载接口不可用');
    expect(saved).toEqual([]);
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('文件已删除');
    expect(saved).toEqual([]);
    await act(async () => button.click());
    expect(
      fetchImpl.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('path')),
    ).toEqual([path, path, path]);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(await createObjectURL.mock.calls[0][0].text()).toBe(content);
    expect(saved).toEqual(['演示 稿.pptx']);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:archer-test'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    click.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('本机文档点击路径打开原件，失败时保留独立的下载副本入口', async () => {
  const path = '成果/演示 稿.pptx';
  const archive = '成果/素材.zip';
  const open = vi.fn<(file: string) => Promise<void>>();
  open.mockRejectedValueOnce(new Error('没有关联应用')).mockResolvedValueOnce(undefined);
  const download = vi.fn<(file: string) => Promise<Blob>>(async () => new Blob());
  const createObjectURL = vi.fn(() => 'blob:archer-test');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(FinalAnswer, {
          text: `[下载 PPT](workspace:/成果/演示%20稿.pptx) 和 \`${archive}\`。`,
          onOpenDocument: open,
          onDownloadFile: download,
        }),
      ),
    );
    expect(open).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    const fileLink = host.querySelector<HTMLButtonElement>(`button[title="${path}"]`)!;
    expect(fileLink.textContent).toBe(path);
    expect(fileLink.getAttribute('aria-label')).toBe(`打开 ${path}`);
    await act(async () => fileLink.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('打开失败：没有关联应用');
    await act(async () => fileLink.click());
    expect(open.mock.calls).toEqual([[path], [path]]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(download).not.toHaveBeenCalled();

    const saveCopy = host.querySelector<HTMLButtonElement>('button[title="下载副本"]')!;
    await act(async () => saveCopy.click());
    const archiveLink = host.querySelector<HTMLButtonElement>(`button[title="${archive}"]`)!;
    await act(async () => archiveLink.click());
    expect(download.mock.calls).toEqual([[path], [archive]]);
    expect(save).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(2));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    save.mockRestore();
    vi.unstubAllGlobals();
  }
});
