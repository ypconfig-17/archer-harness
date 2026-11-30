import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isWorkspaceDocumentPath } from '@archer/contracts';

/** 只解析会话根目录内的普通文档；校验真实目标，防止链接越界或打开其他类型。 */
export async function resolveWorkspaceDocument(
  cwd: string | undefined,
  file: string,
): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) throw new Error('会话没有可用的本地工作区目录。');
  if (!isWorkspaceDocumentPath(file)) throw new Error('该文件类型无法直接打开。');

  const root = await realpath(cwd).catch(() => null);
  if (!root) throw new Error('会话工作区目录已不可访问。');
  const target = await realpath(resolve(root, file)).catch(() => null);
  if (!target) throw new Error('文件不存在或不可访问。');

  // 先检查真实目标是否越界或属于其他类型，再读取其元数据。
  const targetPath = relative(root, target).split(sep).join('/');
  if (!isWorkspaceDocumentPath(targetPath)) {
    throw new Error('只能打开工作区内的普通文档或图片。');
  }

  const info = await lstat(target).catch(() => null);
  if (!info) throw new Error('文件不存在或不可访问。');
  if (!info.isFile() || (info.mode & 0o111) !== 0) {
    throw new Error('只能打开不可执行的普通文件。');
  }

  return target;
}
