/**
 * 工作区文件树与源文件只读协议。
 *
 * 仅用于工作台浏览会话工作区内的目录结构与源文件内容，不修改磁盘或写入任务事实。
 */

import { z } from 'zod';

/** 工作区下载使用可移植的正斜杠相对路径，调用方不能借路径指定宿主根目录。 */
export function isWorkspaceDownloadPath(path: string): boolean {
  return (
    !/^[A-Za-z]:/.test(path) &&
    !Array.from(path).some(
      (character) =>
        character === '\\' || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** 仅常见文档和位图可交给系统应用打开，其他交付文件仍可保存副本。 */
export function isWorkspaceDocumentPath(path: string): boolean {
  return (
    isWorkspaceDownloadPath(path) &&
    !path.includes(':') &&
    /\.(?:pptx|docx|xlsx|pdf|png|jpe?g|webp|gif)$/i.test(path)
  );
}

export interface WorkspaceTreeNode {
  name: string;
  /** 相对于工作区根目录的路径（使用正斜杠）。 */
  path: string;
  kind: 'file' | 'directory';
  children?: WorkspaceTreeNode[];
}

export const WorkspaceTreeNodeSchema: z.ZodType<WorkspaceTreeNode> = z.lazy(() =>
  z
    .object({
      name: z.string().min(1),
      path: z.string().min(1),
      kind: z.enum(['file', 'directory']),
      children: z.array(WorkspaceTreeNodeSchema).optional(),
    })
    .strict(),
);

export const WorkspaceTreeSchema = z.discriminatedUnion('available', [
  z
    .object({
      available: z.literal(false),
      reason: z.enum(['no-workspace', 'read-failed']),
      detail: z.string().min(1),
    })
    .strict(),
  z
    .object({
      available: z.literal(true),
      root: z.string().min(1),
      nodes: z.array(WorkspaceTreeNodeSchema),
      /** 节点数超出单次扫描上限时为 true。 */
      truncated: z.boolean(),
    })
    .strict(),
]);
export type WorkspaceTree = z.infer<typeof WorkspaceTreeSchema>;

export const WorkspaceFileContentSchema = z
  .object({
    path: z.string().min(1),
    binary: z.boolean(),
    truncated: z.boolean(),
    totalLines: z.number().int().nonnegative(),
    content: z.string().optional(),
  })
  .strict();
export type WorkspaceFileContent = z.infer<typeof WorkspaceFileContentSchema>;
