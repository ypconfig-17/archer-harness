/** 技能包资源：只读清单、路径约束与受限读取；脚本只允许查看，不在这里执行。 */
import { constants, lstatSync, readdirSync, statSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { OperationRejected } from '@archer/contracts';
import type { SkillResource } from '@archer/contracts';
import { contentRevision } from './hash.js';

export const SKILL_RESOURCE_ROOTS = ['references', 'scripts', 'assets'] as const;
/** 只有参考文档和脚本正文可读；assets 用于展示或复制，不当作文本加载。 */
export const SKILL_READABLE_ROOTS = ['references', 'scripts'] as const;
export const SKILL_RESOURCE_LIST_LIMIT = 100;
export const SKILL_RESOURCE_PAGE_BYTES = 32_768;
export const SKILL_RESOURCE_MAX_BYTES = 262_144;

export interface SkillResourceListing {
  readonly resources: readonly SkillResource[];
  readonly truncated: boolean;
}

function ignored(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** 清单只收录普通文件；符号链接不进入声明，避免展示未声明的跳转目标。 */
export function listSkillResources(directory: string): SkillResourceListing {
  const resources: SkillResource[] = [];
  let truncated = false;
  const visit = (absolute: string, relative: string): void => {
    let entries;
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch (error) {
      if (ignored(error)) return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (truncated) return;
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(join(absolute, entry.name), next);
        continue;
      }
      if (!entry.isFile()) continue;
      if (resources.length >= SKILL_RESOURCE_LIST_LIMIT) {
        truncated = true;
        return;
      }
      let size: number;
      try {
        size = statSync(join(absolute, entry.name)).size;
      } catch (error) {
        if (ignored(error)) continue;
        throw error;
      }
      resources.push({ path: next, size });
    }
  };
  for (const root of SKILL_RESOURCE_ROOTS) {
    const absolute = join(directory, root);
    // 根目录本身也不能通过符号链接把其他目录的文件名写进能力声明。
    try {
      if (lstatSync(absolute).isDirectory()) visit(absolute, root);
    } catch (error) {
      if (!ignored(error)) throw error;
    }
  }
  return { resources, truncated };
}

/** 拒绝绝对路径、反斜杠、空段和上级目录；只接受 references/ 或 scripts/ 下的相对文件。 */
function normalizeResourcePath(value: string): string {
  const segments = value.split('/');
  const invalid =
    !value ||
    value.includes('\\') ||
    value.includes('\u0000') ||
    segments.some((segment) => !segment || segment === '.' || segment === '..') ||
    !SKILL_READABLE_ROOTS.includes(segments[0] as (typeof SKILL_READABLE_ROOTS)[number]) ||
    segments.length < 2;
  if (invalid)
    throw new OperationRejected(
      'Skill resources must be relative paths under references/ or scripts/.',
      'INVALID_ARGUMENT',
    );
  return segments.join('/');
}

export interface SkillResourceContent {
  readonly path: string;
  readonly content: string;
  readonly revision: string;
  readonly nextOffset?: number;
}

/**
 * 文件大小与页大小分别限制 I/O 和模型输入。下一页须匹配整份文件的内容 revision，
 * 防止文件修改后把两份不同快照拼成一份文档。
 */
export async function readSkillResource(
  directory: string,
  path: string,
  signal: AbortSignal,
  offset = 0,
  expectedRevision?: string,
): Promise<SkillResourceContent> {
  if (signal.aborted)
    throw new OperationRejected('Skill resource reading was cancelled before access.', 'ABORTED');
  const normalized = normalizeResourcePath(path);
  const skillRoot = await realpath(directory);
  const resourceRoot = join(skillRoot, normalized.split('/')[0]!);
  let target: string;
  try {
    target = await realpath(join(directory, ...normalized.split('/')));
  } catch (error) {
    if (ignored(error))
      throw new OperationRejected(
        `Skill resource ${normalized} does not exist.`,
        'INVALID_ARGUMENT',
      );
    throw error;
  }
  const resourcePath = relative(resourceRoot, target);
  if (resourcePath === '..' || resourcePath.startsWith(`..${sep}`) || isAbsolute(resourcePath)) {
    throw new OperationRejected(
      'Skill resource resolves outside its allowed directory.',
      'PERMISSION_DENIED',
    );
  }
  // Windows 等平台未定义 O_NONBLOCK / O_NOFOLLOW，按 0 回退。
  const file = await open(
    target,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  const bytes = await (async () => {
    try {
      const info = await file.stat();
      if (!info.isFile())
        throw new OperationRejected('Skill resources must be regular files.', 'INVALID_ARGUMENT');
      if (info.size > SKILL_RESOURCE_MAX_BYTES) throw resourceTooLarge(normalized);
      // 最多多读一个字节，即使文件并发增长也不会无界读取。
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let count = 0;
      while (count < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, count, buffer.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      if (count > SKILL_RESOURCE_MAX_BYTES) throw resourceTooLarge(normalized);
      if (count > info.size || (await file.stat()).mtimeMs !== info.mtimeMs) {
        throw new OperationRejected(
          'Skill resource changed while reading. Retry from the beginning.',
          'CONFLICT',
        );
      }
      signal.throwIfAborted();
      return buffer.subarray(0, count);
    } finally {
      await file.close();
    }
  })();
  const revision = contentRevision(bytes);
  if (offset > 0 && !expectedRevision) {
    throw new OperationRejected(
      'Pass the revision from the previous page when continuing.',
      'INVALID_ARGUMENT',
    );
  }
  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw new OperationRejected('Skill resource changed. Retry from the beginning.', 'CONFLICT');
  }
  const isContinuation = (index: number) => (bytes[index]! & 0xc0) === 0x80;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > bytes.length ||
    isContinuation(offset)
  ) {
    throw new OperationRejected('Offset must be a valid UTF-8 byte boundary.', 'INVALID_ARGUMENT');
  }
  let end = Math.min(offset + SKILL_RESOURCE_PAGE_BYTES, bytes.length);
  // 收回到完整 UTF-8 字符边界，中文等多字节字符不会跨页损坏。
  while (end > offset && isContinuation(end)) end--;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(offset, end),
    );
  } catch {
    throw new OperationRejected('Skill resources must be UTF-8 text.', 'INVALID_ARGUMENT');
  }
  if (content.includes('\u0000') || (end === offset && offset < bytes.length)) {
    throw new OperationRejected('Skill resources must be UTF-8 text.', 'INVALID_ARGUMENT');
  }
  return {
    path: normalized,
    content,
    revision,
    ...(end < bytes.length ? { nextOffset: end } : {}),
  };
}

function resourceTooLarge(path: string) {
  return new OperationRejected(
    `Skill resource ${path} exceeds the ${SKILL_RESOURCE_MAX_BYTES} byte limit.`,
    'INVALID_ARGUMENT',
  );
}
