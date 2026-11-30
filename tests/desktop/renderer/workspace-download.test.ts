// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FinalAnswer } from '../../../apps/desktop/renderer/src/ui/ai-ui/conversation/Content';

it('点击交付入口才读取文件，失败后可重试并用原名保存', async () => {
  const blob = new Blob(['原始内容']);
  const fetchFile = vi.fn<(path: string) => Promise<Blob>>();
  fetchFile.mockRejectedValueOnce(new Error('文件已删除')).mockResolvedValueOnce(blob);
  const createObjectURL = vi.fn(() => 'blob:archer-test');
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
          text: '[下载 PPT](workspace:/成果/演示%20稿.pptx)',
          onDownloadFile: fetchFile,
        }),
      ),
    );
    expect(fetchFile).not.toHaveBeenCalled();
    const button = host.querySelector<HTMLButtonElement>('button[title="成果/演示 稿.pptx"]')!;
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('文件已删除');
    expect(saved).toEqual([]);
    await act(async () => button.click());
    expect(fetchFile.mock.calls).toEqual([['成果/演示 稿.pptx'], ['成果/演示 稿.pptx']]);
    expect(createObjectURL).toHaveBeenCalledWith(blob);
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
