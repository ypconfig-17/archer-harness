import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveWorkspaceDocument } from '../../apps/desktop/src/workspace-document';

it('只把会话工作区内普通文档的真实路径交给系统打开', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'archer-workspace-document-'));
  const cwd = join(parent, 'workspace');
  const file = '成果/演示 稿.pptx';
  try {
    await mkdir(join(cwd, '成果'), { recursive: true });
    await writeFile(join(cwd, file), 'presentation');
    await writeFile(join(parent, '外部.pptx'), 'outside workspace');
    await writeFile(join(cwd, '脚本.sh'), 'script');
    await mkdir(join(cwd, '目录.pdf'));
    await symlink(join(parent, '外部.pptx'), join(cwd, '外链.pptx'));
    await symlink(join(cwd, '脚本.sh'), join(cwd, '脚本.pdf'));

    expect(await resolveWorkspaceDocument(cwd, file)).toBe(await realpath(join(cwd, file)));
    for (const invalid of [
      '../外部.pptx',
      join(cwd, file),
      '外链.pptx',
      '脚本.sh',
      '脚本.pdf',
      '目录.pdf',
      '文件.pptx:stream',
    ]) {
      await expect(resolveWorkspaceDocument(cwd, invalid)).rejects.toThrow();
    }
    await expect(resolveWorkspaceDocument(cwd, '缺失.pptx')).rejects.toThrow('文件不存在');
    await expect(resolveWorkspaceDocument(undefined, file)).rejects.toThrow('本地工作区目录');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
