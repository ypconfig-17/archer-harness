/** 文件搜索工具（glob / grep）的提示词与 Schema。 */
import type { SchemaDescriptor } from '@archer/contracts';

// ─────────────────────────────── glob 工具 ───────────────────────────────

/** glob 默认返回数量 */
export const TOOL_GLOB_DEFAULT_MAX_RESULTS = 500;

/** glob 最大返回数量 */
export const TOOL_GLOB_MAX_RESULTS_LIMIT = 5000;

/** glob 工具摘要，供宿主界面展示 */
export const TOOL_GLOB_SUMMARY = '按 glob 模式查找文件，跳过常见构建目录。';

/** glob 工具 schema */
export const TOOL_GLOB_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description:
        'Glob pattern such as **/*.ts; a pattern without "/" matches file names at any depth',
    },
    path: {
      type: 'string',
      description: 'Workspace-relative search root; use . for the workspace root',
    },
    maxResults: {
      type: 'integer',
      description: `Maximum paths to return (default ${TOOL_GLOB_DEFAULT_MAX_RESULTS}, max ${TOOL_GLOB_MAX_RESULTS_LIMIT})`,
    },
  },
  required: ['pattern', 'path'],
};

/** glob 工具说明 */
export const TOOL_GLOB_DOCS =
  'Find workspace files by glob pattern in traversal order, skipping common build directories (node_modules, dist, build, .git). Directories are omitted.';

/** glob 模式为空 */
export const TOOL_GLOB_PATTERN_EMPTY = 'Glob pattern must not be empty.';

/** glob 模式非法 */
export const TOOL_GLOB_PATTERN_INVALID =
  'Glob pattern must be relative and must not contain ".." segments.';

/** glob 无匹配 */
export const TOOL_GLOB_NO_MATCHES = 'No files matched.';

/** glob 结果截断 */
export function toolGlobTruncated(limit: number): string {
  return `[Results truncated at ${limit}. Refine the pattern or path.]`;
}

// ─────────────────────────────── grep 工具 ───────────────────────────────

/** grep 默认返回数量 */
export const TOOL_GREP_DEFAULT_MAX_RESULTS = 200;

/** grep 最大返回数量 */
export const TOOL_GREP_MAX_RESULTS_LIMIT = 2000;

/** grep 单行预览最大字符数 */
export const TOOL_GREP_MAX_LINE_CHARS = 240;

/** grep 工具摘要，供宿主界面展示 */
export const TOOL_GREP_SUMMARY = '用正则表达式搜索文件内容。';

/** grep 工具 schema */
export const TOOL_GREP_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: 'JavaScript regular expression' },
    path: {
      type: 'string',
      description: 'Workspace-relative search root; use . for the workspace root',
    },
    glob: {
      type: 'string',
      description: 'Only search files matching this glob pattern',
    },
    ignoreCase: { type: 'boolean', description: 'Case-insensitive search (default false)' },
    maxResults: {
      type: 'integer',
      description: `Maximum matches to return (default ${TOOL_GREP_DEFAULT_MAX_RESULTS}, max ${TOOL_GREP_MAX_RESULTS_LIMIT})`,
    },
  },
  required: ['pattern', 'path'],
};

/** grep 工具说明 */
export const TOOL_GREP_DOCS =
  'Search workspace files with a JS regex, returning "path:line:column: text" sorted by path and line. Unreadable files and build directories are skipped.';

/** grep 正则非法 */
export function toolGrepInvalidPattern(message: string): string {
  return `Invalid regular expression: ${message}`;
}

/** grep 无匹配 */
export const TOOL_GREP_NO_MATCHES = 'No matches.';

/** grep 结果截断 */
export function toolGrepTruncated(limit: number): string {
  return `[Results truncated at ${limit}. Refine the pattern, glob or path.]`;
}

/** grep 单条匹配 */
export function toolGrepMatch(
  path: string,
  line: number,
  column: number,
  text: string,
): string {
  return `${path}:${line}:${column}: ${text}`;
}

/** grep 匹配行截断后缀 */
export const TOOL_GREP_LINE_TRUNCATED = '…';
