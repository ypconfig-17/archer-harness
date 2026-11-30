/**
 * 工作区文件树与源文件只读服务。
 *
 * 仅从会话记录的工作区根目录读取，严格限制在真实工作区路径内，防止路径穿越。
 */

import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import {
  ArcherError,
  isWorkspaceDownloadPath,
  type WorkspaceFileContent,
  type WorkspaceTree,
  type WorkspaceTreeNode,
} from '@archer/contracts';

const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  '.next',
  '.cache',
  '.DS_Store',
]);

const MAX_TREE_NODES = 3000;
const MAX_TREE_DEPTH = 12;
const MAX_FILE_BYTES = 512 * 1024;

function toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target);
  if (sep === '/') return rel;
  return rel.split(sep).join(posix.sep);
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function readWorkspaceTree(cwd?: string): Promise<WorkspaceTree> {
  if (!cwd) {
    return { available: false, reason: 'no-workspace', detail: '会话没有记录工作区目录' };
  }
  try {
    const rootReal = await realpath(cwd);
    const counter = { count: 0, truncated: false };

    const walk = async (dir: string, depth: number): Promise<WorkspaceTreeNode[]> => {
      if (depth > MAX_TREE_DEPTH || counter.count >= MAX_TREE_NODES) {
        counter.truncated = true;
        return [];
      }
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name);
      });

      const nodes: WorkspaceTreeNode[] = [];
      for (const entry of entries) {
        if (counter.count >= MAX_TREE_NODES) {
          counter.truncated = true;
          break;
        }
        if (IGNORED_NAMES.has(entry.name)) continue;
        // 跳过符号链接，避免跳出工作区或产生目录环。
        if (entry.isSymbolicLink()) continue;

        const full = resolve(dir, entry.name);
        const rel = toPosixRelative(rootReal, full);
        if (entry.isDirectory()) {
          counter.count++;
          const children = await walk(full, depth + 1);
          nodes.push({ name: entry.name, path: rel, kind: 'directory', children });
        } else if (entry.isFile()) {
          counter.count++;
          nodes.push({ name: entry.name, path: rel, kind: 'file' });
        }
      }
      return nodes;
    };

    const nodes = await walk(rootReal, 0);
    return {
      available: true,
      root: rootReal,
      nodes,
      truncated: counter.truncated,
    };
  } catch (error) {
    return {
      available: false,
      reason: 'read-failed',
      detail: error instanceof Error ? error.message : '读取工作区目录失败',
    };
  }
}

/** 检查词法路径和真实目标，保留工作区内的符号链接，拒绝指向工作区外的目标。 */
async function resolveWorkspaceFile(cwd: string | undefined, path: string) {
  if (!cwd) {
    throw new ArcherError('INVALID_ARGUMENT', '会话没有记录工作区目录');
  }
  if (!path) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径不能为空');
  }

  const rootReal = await realpath(cwd);
  const candidate = resolve(rootReal, path);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径超出工作区范围');
  }

  let targetReal: string;
  try {
    targetReal = await realpath(candidate);
  } catch {
    throw new ArcherError('NOT_FOUND', `文件不存在或不可访问：${path}`);
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径超出工作区范围');
  }

  return { rootReal, targetReal };
}

/** 下载只读已打开的文件描述符，避免稍后按原始路径重新打开文件。 */
export async function openWorkspaceDownload(cwd: string | undefined, path: string) {
  if (!isWorkspaceDownloadPath(path) || (process.platform === 'win32' && path.includes(':'))) {
    throw new ArcherError('INVALID_ARGUMENT', '下载需要工作区相对文件路径');
  }
  const { rootReal, targetReal } = await resolveWorkspaceFile(cwd, path);
  const before = await lstat(targetReal);
  if (!before.isFile()) {
    throw new ArcherError('INVALID_ARGUMENT', '目标路径不是普通文件');
  }
  // 文件被替换时不跟随新的末级链接，也不等待被替换成的管道。
  const file = await open(
    targetReal,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const actual = await file.stat();
    if (
      !actual.isFile() ||
      actual.dev !== before.dev ||
      actual.ino !== before.ino ||
      !isInsideRoot(rootReal, await realpath(targetReal))
    ) {
      throw new ArcherError('CONFLICT', '文件在下载准备期间发生变化，请重试');
    }
    // 成功后由响应流关闭句柄，文件名沿用用户看到的路径末段。
    return { filename: posix.basename(path), stream: file.createReadStream() };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readWorkspaceFile(
  cwd: string | undefined,
  requestedPath: string,
): Promise<WorkspaceFileContent> {
  const { rootReal, targetReal } = await resolveWorkspaceFile(cwd, requestedPath.trim());
  const stat = await lstat(targetReal);
  if (!stat.isFile()) {
    throw new ArcherError('INVALID_ARGUMENT', '目标路径不是普通文件');
  }

  const relPath = toPosixRelative(rootReal, targetReal);
  if (stat.size > MAX_FILE_BYTES) {
    return {
      path: relPath,
      binary: false,
      truncated: true,
      totalLines: 0,
    };
  }

  const buffer = await readFile(targetReal);
  if (buffer.includes(0)) {
    return {
      path: relPath,
      binary: true,
      truncated: false,
      totalLines: 0,
    };
  }

  const content = buffer.toString('utf8');
  const totalLines = content === '' ? 0 : content.split('\n').length;
  return {
    path: relPath,
    binary: false,
    truncated: false,
    totalLines,
    content,
  };
}
