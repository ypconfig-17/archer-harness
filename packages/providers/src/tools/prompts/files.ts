/** 文件读写与目录列举工具（read / write / edit / list）的提示词与 Schema。 */
import type { SchemaDescriptor } from '@archer/contracts';

// ─────────────────────────────── read 工具 ───────────────────────────────

/** read 默认返回行数 */
export const TOOL_READ_DEFAULT_LIMIT = 2000;

/** read 最大返回行数 */
export const TOOL_READ_MAX_LIMIT = 10000;

/** read 单行最大字符数 */
export const TOOL_READ_MAX_LINE_LENGTH = 2000;

/** read 返回内容最大字节数 */
export const TOOL_READ_MAX_BYTES = 256 * 1024;

/** read 工具摘要，供宿主界面展示 */
export const TOOL_READ_SUMMARY = '读取工作区文本文件，返回带行号的分页窗口。';

/** read 工具 schema */
export const TOOL_READ_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path, or absolute host path within the workspace',
    },
    offset: {
      type: 'integer',
      description: 'First line to return, 1-based (default 1)',
    },
    limit: {
      type: 'integer',
      description: `Maximum lines to return (default ${TOOL_READ_DEFAULT_LIMIT}, max ${TOOL_READ_MAX_LIMIT})`,
    },
  },
  required: ['path'],
};

/** read 工具说明（精简掉与 Schema 重复的参数列表和示例，保留核心格式与边界） */
export const TOOL_READ_DOCS = `Read a UTF-8 text file in the workspace as "LINE: TEXT". Long lines truncate at ${TOOL_READ_MAX_LINE_LENGTH} chars; binary files are rejected.`;

/** read 起始行超出文件行数 */
export function toolReadOffsetOutOfRange(offset: number, totalLines: number, path: string): string {
  return `offset ${offset} is beyond the end of "${path}" (${totalLines} lines).`;
}

/** read 带行号的单行输出 */
export function toolReadLine(number: number, text: string): string {
  return `${number}: ${text}`;
}

/** read 单行截断标记 */
export function toolReadLineTruncated(limit: number): string {
  return `… [line truncated to ${limit} characters]`;
}

/** read 末尾范围提示 */
export function toolReadFooter(
  offset: number,
  endLine: number,
  totalLines: number,
  truncatedByBytes: boolean,
): string {
  if (totalLines === 0) return '[Empty file.]';
  if (truncatedByBytes) {
    return `[Showing lines ${offset}-${endLine} of ${totalLines}; output byte limit reached. Continue with offset=${endLine + 1}.]`;
  }
  if (endLine < totalLines) {
    return `[Showing lines ${offset}-${endLine} of ${totalLines}; continue with offset=${endLine + 1}.]`;
  }
  return `[End of file: ${totalLines} lines.]`;
}

// ─────────────────────────────── write 工具 ───────────────────────────────

/** write 工具摘要，供宿主界面展示 */
export const TOOL_WRITE_SUMMARY = '创建或整体覆盖文本文件，要求父目录已存在。';

/** write 工具 schema */
export const TOOL_WRITE_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path, or absolute host path within the workspace',
    },
    content: { type: 'string', description: 'Complete file content' },
    expectedRevision: {
      type: ['string', 'null'],
      description:
        'Target file CAS: omitted is unconditional; null is create-only; string must match the target revision.',
    },
  },
  required: ['path', 'content'],
};

/** write 工具说明 */
export const TOOL_WRITE_DOCS =
  'Create or overwrite a UTF-8 text file (parent directory must exist). Read first and prefer edit for small changes.';

/** write 成功输出 */
export function toolWriteOutput(path: string, bytes: number): string {
  return `Wrote ${path} (${bytes} bytes).`;
}

// ─────────────────────────────── edit 工具 ───────────────────────────────

/** edit 工具摘要，供宿主界面展示 */
export const TOOL_EDIT_SUMMARY = '替换文件中的精确文本，默认要求唯一匹配。';

/** edit 工具 schema */
export const TOOL_EDIT_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path, or absolute host path within the workspace',
    },
    expectedRevision: {
      type: 'string',
      description: 'Optional target file revision. Edit always writes with the revision it read.',
    },
    old_string: { type: 'string', description: 'Exact text to replace' },
    new_string: { type: 'string', description: 'Replacement text; empty deletes the match' },
    replace_all: {
      type: 'boolean',
      description: 'Replace every match; default false requires a unique match',
    },
  },
  required: ['path', 'old_string', 'new_string'],
};

/** edit 工具说明 */
export const TOOL_EDIT_DOCS =
  'Replace exact text in a UTF-8 text file (old_string must match exactly). Preserves CRLF line endings.';

/** edit 原文为空 */
export const TOOL_EDIT_OLD_EMPTY = '"old_string" must not be empty.';

/** edit 新旧文本相同 */
export const TOOL_EDIT_UNCHANGED = '"old_string" and "new_string" are identical; nothing to edit.';

/** edit 未找到原文 */
export function toolEditNotFound(path: string): string {
  return `"old_string" was not found in ${path}.`;
}

/** edit 匹配不唯一 */
export function toolEditMultipleMatches(path: string, count: number): string {
  return `"old_string" matched ${count} times in ${path}. Provide more context or set replace_all.`;
}

/** edit 成功输出 */
export function toolEditOutput(path: string, replacements: number, bytes: number): string {
  return `Replaced ${replacements} occurrence(s) in ${path} (${bytes} bytes).`;
}

// ─────────────────────────────── list 工具 ───────────────────────────────

/** list 工具摘要，供宿主界面展示 */
export const TOOL_LIST_SUMMARY = '列出工作区目录的直接子项。';

/** list 工具 schema */
export const TOOL_LIST_SCHEMA: SchemaDescriptor = {
  type: 'object',
  required: ['path'],
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative directory path; use . for the workspace root',
    },
  },
};

/** list 工具说明 */
export const TOOL_LIST_DOCS = 'List direct children of a workspace directory as [dir] or [file].';

/** list 空目录 */
export const TOOL_LIST_EMPTY = '(empty directory)';

/** list 标题 */
export function toolListHeading(path: string): string {
  return `Listing ${path}:`;
}
