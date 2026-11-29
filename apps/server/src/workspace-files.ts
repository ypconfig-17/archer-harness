/**
 * 工作区文件树与源文件只读服务。
 *
 * 仅从会话记录的工作区根目录读取，严格限制在真实工作区路径内，防止路径穿越。
 */

import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import {
  ArcherError,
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
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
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

export async function readWorkspaceFile(
  cwd: string | undefined,
  requestedPath: string,
): Promise<WorkspaceFileContent> {
  if (!cwd) {
    throw new ArcherError('INVALID_ARGUMENT', '会话没有记录工作区目录');
  }
  const normalized = requestedPath.trim();
  if (!normalized) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径不能为空');
  }

  const rootReal = await realpath(cwd);
  const candidate = isAbsolute(normalized) ? resolve(normalized) : resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径超出工作区范围');
  }

  let targetReal: string;
  try {
    targetReal = await realpath(candidate);
  } catch {
    throw new ArcherError('NOT_FOUND', `文件不存在：${normalized}`);
  }
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new ArcherError('INVALID_ARGUMENT', '文件路径超出工作区范围');
  }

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
