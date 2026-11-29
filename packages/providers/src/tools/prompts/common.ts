/** 工具通用错误文案与本地文件系统异常提示；面向模型的文字使用英文。 */
import type { FileEntry } from '@archer/contracts';

/** 工具执行被取消 */
export const TOOL_OPERATION_CANCELLED = 'Tool operation was cancelled.';

/** 工具载荷必须是对象 */
export const TOOL_PAYLOAD_MUST_BE_OBJECT = 'Tool payload must be a JSON object.';

/** 工具路径字段必须是非空字符串 */
export function toolFieldMustBeString(key: string): string {
  return `"${key}" must be a string.`;
}

/** 工具字段必须是非空字符串 */
export function toolFieldMustBeNonEmptyString(key: string): string {
  return `"${key}" must be a non-empty string.`;
}

/** 工具字段必须是布尔值 */
export function toolFieldMustBeBoolean(key: string): string {
  return `"${key}" must be a boolean.`;
}

/** 工具字段必须是范围内整数 */
export function toolFieldMustBeInteger(key: string, min: number, max?: number): string {
  const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
  return `"${key}" must be an integer ${range}.`;
}

/** 文件操作输出的目标 revision；与执行入口自身的版本分开表达 */
export function toolTargetRevision(path: string, revision: string | null): string {
  return `Target: ${path}\nTarget revision: ${JSON.stringify(revision)}`;
}

export const TOOL_WORKSPACE_REQUIRED =
  'Execution requires an explicitly configured agent workspace.';
export const TOOL_HUMAN_RUNTIME_REQUIRED =
  'Human interaction requires the Runtime waiting boundary.';

/** 目录项描述；不暴露宿主机路径 */
export function fsEntryDescription(name: string, isDirectory: boolean): string {
  return `${isDirectory ? 'Directory' : 'File'}: ${name}`;
}

/** 目录 inspect 的列表行；同样使用能力形态标签 */
export function fsListingLine(name: string, isDirectory: boolean): string {
  return `[${fileKindLabel(isDirectory ? 'dir' : 'file')}] ${name}`;
}

/** 空目录 */
export const FS_EMPTY_DIRECTORY = '(empty directory)';

/** 文件超过读取上限 */
export function fsFileTooLarge(size: number, maxBytes: number, path: string): string {
  return `File too large (${size} bytes, limit ${maxBytes} bytes): ${path}`;
}

/** 二进制文件不能按文本读取 */
export function fsBinaryFile(path: string): string {
  return `Binary files cannot be read as text: ${path}`;
}

/** 特殊文件不能参与普通文件的读取、摘要与写入。 */
export function fsNotRegularFile(path: string): string {
  return `Only regular files are supported: ${path}`;
}

/** 父路径越出工作根 */
export function fsParentEscapesRoot(path: string): string {
  return `Parent path escapes the workspace root: ${path}`;
}

/** 写入后无法回读文件状态 */
export const FS_WRITE_UNREADABLE = 'File state could not be read after writing.';

/** 写入成功 */
export function fsWriteOutput(path: string, bytes: number): string {
  return `Wrote ${path} (${bytes} bytes)`;
}

/** 路径包含 NUL 或反斜杠 */
export const FS_PATH_INVALID_CHARACTERS = 'Path contains invalid characters.';

/** provider 只接受相对路径 */
export function fsPathMustBeRelative(path: string): string {
  return `File backend only accepts relative paths: ${path}`;
}

/** 路径包含空段、`.` 或 `..` */
export function fsPathInvalidSegment(path: string): string {
  return `Path contains an invalid segment: ${path}`;
}

/** 路径越出工作根 */
export function fsPathEscapesRoot(path: string): string {
  return `Path escapes the workspace root: ${path}`;
}

/** 真实路径（symlink）越出工作根；只展示工作目录内路径 */
export function fsSymlinkEscapesRoot(path: string): string {
  return `Path escapes the workspace root through a symlink: ${path}`;
}

/** 工作目录的说明。 */
export const FS_ROOT_DESCRIPTION = `Local workspace files.
Parent directories must exist. expectedRevision supports create-only and content CAS.
Conditional writes serialize within this LocalFilesystem module instance; external writers are not synchronized.`;

/** 文件不存在 */
export function fileNotFound(path: string): string {
  return `File not found: ${path}`;
}

/** 目录不可写入 */
export function directoryNotWritable(path: string): string {
  return `Cannot write to a directory: ${path}`;
}

/** create-only 命中已存在文件 */
export function fileAlreadyExists(path: string): string {
  return `File already exists: ${path}`;
}

/** CAS revision 不匹配 */
export function revisionMismatch(path: string): string {
  return `Revision mismatch: ${path}`;
}

/** 父文件不存在 */
export function parentNotFound(path: string): string {
  return `Parent path not found: ${path}`;
}

/** 父路径不是目录 */
export function parentNotDirectory(path: string): string {
  return `Parent path is not a directory: ${path}`;
}

/** 工作环境目录列表使用实际文件形态，不使用能力空间的交互标签。 */
export function fileKindLabel(kind: FileEntry['kind']): string {
  return kind;
}
