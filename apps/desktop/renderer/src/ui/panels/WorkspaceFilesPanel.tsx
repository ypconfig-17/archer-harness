import { FileTaskMenu, type FileTaskProps } from './FileTaskMenu';
/** 工作区文件浏览器：展示完整工作区目录树与带行号的源文件只读视图。 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  CodeBlockCopyButton,
  CodeSnippet,
  FileTree,
  Icon,
  SearchInput,
  type FileTreeNode,
} from '@archer/ui';
import type { WorkspaceTreeNode } from '@archer/contracts';
import { useWorkspaceFile, useWorkspaceTree } from '../../hooks/use-workspace-files';
import { FileTreeToggle } from './FileTreeToggle';
import { FileBreadcrumb, FileReaderLayout } from './FileReaderLayout';

export interface WorkspaceFileFocus {
  path: string;
  startLine?: number;
  endLine?: number;
}

function toFileTreeNodes(nodes: readonly WorkspaceTreeNode[], query: string): FileTreeNode[] {
  const needle = query.trim().toLocaleLowerCase();
  const convert = (items: readonly WorkspaceTreeNode[]): FileTreeNode[] => {
    const result: FileTreeNode[] = [];
    for (const item of items) {
      if (item.kind === 'directory') {
        const children = convert(item.children ?? []);
        if (!needle || children.length > 0 || item.name.toLocaleLowerCase().includes(needle)) {
          result.push({
            type: 'folder',
            path: item.path,
            name: item.name,
            children,
          });
        }
      } else if (!needle || item.path.toLocaleLowerCase().includes(needle)) {
        result.push({
          type: 'file',
          path: item.path,
          name: item.name,
        });
      }
    }
    return result;
  };
  return convert(nodes);
}

/** 根据工具调用里的绝对或相对路径，统一转为工作区相对路径。 */
function normalizeSelectionPath(targetPath: string, workspaceRoot?: string): string {
  const normalized = targetPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!workspaceRoot) return normalized;
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized === root) return '';
  if (normalized.startsWith(`${root}/`)) {
    return normalized.slice(root.length + 1);
  }
  return normalized;
}

export function WorkspaceFilesPanel({
  onFileTask,
  fileTaskDisabled,
  agentId,
  initialFile,
  initialTreeOpen = !initialFile,
}: FileTaskProps & {
  agentId: string;
  initialFile?: WorkspaceFileFocus;
  initialTreeOpen?: boolean;
}) {
  // 直接打开文件时先让出全部阅读宽度，从工作台进入时优先浏览目录。
  const [treeOpen, setTreeOpen] = useState(initialTreeOpen);
  const treeId = useId();
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(initialFile);
  const readerRef = useRef<HTMLDivElement>(null);

  const treeQuery = useWorkspaceTree(agentId);
  const workspaceRoot = treeQuery.data?.available ? treeQuery.data.root : undefined;

  useEffect(() => {
    if (initialFile) setSelection(initialFile);
  }, [initialFile]);

  const activePath =
    workspaceRoot && selection ? normalizeSelectionPath(selection.path, workspaceRoot) : undefined;
  const fileQuery = useWorkspaceFile(agentId, activePath);
  const resolvedPath = fileQuery.data?.path ?? activePath;
  const file = fileQuery.data;
  const text = fileQuery.isError || file?.binary || file?.truncated ? undefined : file?.content;
  const start = selection?.startLine;
  const focusLines =
    start && Number.isSafeInteger(start) && start >= 1
      ? { start, end: Math.max(start, selection?.endLine ?? start) }
      : undefined;

  // 文件和行范围随同一次选择更新。只滚动源码视口，避免带动相邻对话、目录或工作台标题。
  useLayoutEffect(() => {
    const viewport = readerRef.current?.querySelector<HTMLElement>(
      '[data-slot="code-block-content"]',
    );
    const target = viewport?.querySelector<HTMLElement>('[data-variant="highlighted"]');
    if (!viewport || !target) return;
    viewport.scrollTop = Math.max(
      0,
      target.offsetTop - (viewport.clientHeight - target.offsetHeight) / 2,
    );
  }, [selection, activePath, text]);

  const treeNodes = useMemo(() => {
    if (!treeQuery.data?.available) return [];
    return toFileTreeNodes(treeQuery.data.nodes, query);
  }, [treeQuery.data, query]);

  if (treeQuery.isPending) {
    return (
      <section className="changes-empty-workspace" aria-label="工作区文件">
        <Icon name="folder" size="lg" />
        <p>正在读取工作区目录…</p>
      </section>
    );
  }

  if (treeQuery.isError || (treeQuery.data && !treeQuery.data.available)) {
    const detail =
      treeQuery.data && !treeQuery.data.available
        ? treeQuery.data.detail
        : treeQuery.error instanceof Error
          ? treeQuery.error.message
          : '读取工作区失败';
    return (
      <section className="changes-empty-workspace" aria-label="工作区文件">
        <Icon name="folder" size="lg" />
        <h3>无法打开工作区文件</h3>
        <p>{detail}</p>
        <Button variant="secondary" onClick={() => void treeQuery.refetch()}>
          重试
        </Button>
      </section>
    );
  }

  return (
    <section className="changes-workspace" aria-label="工作区文件">
      <header className="changes-toolbar">
        <FileBreadcrumb path={resolvedPath} placeholder="选择文件查看源码" />
        {text !== undefined && (
          <CodeBlockCopyButton
            key={resolvedPath}
            value={text}
            size="icon-sm"
            title="复制文件内容"
          />
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="刷新工作区文件"
          title="刷新工作区文件"
          disabled={treeQuery.isFetching || fileQuery.isFetching}
          onClick={() => {
            void treeQuery.refetch();
            if (activePath) void fileQuery.refetch();
          }}
        >
          <Icon name="refresh" size="sm" />
        </Button>
        {resolvedPath && (
          <FileTaskMenu
            fileTaskDisabled={fileTaskDisabled}
            onFileTask={onFileTask}
            reference={{
              path: resolvedPath,
              source: 'file',
              root: workspaceRoot,
              ...(focusLines ? { startLine: focusLines.start, endLine: focusLines.end } : {}),
            }}
          />
        )}
        <FileTreeToggle
          expanded={treeOpen}
          treeId={treeId}
          onToggle={() => setTreeOpen((open) => !open)}
        />
      </header>
      <FileReaderLayout
        tree={
          treeOpen && (
            <aside id={treeId} className="changes-outline" aria-label="工作区文件导航">
              <SearchInput
                className="changes-search"
                aria-label="筛选工作区文件"
                placeholder="筛选文件…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <div className="changes-scope">
                <span>工作区目录</span>
                {treeQuery.data?.available && treeQuery.data.truncated && <span>已截断</span>}
              </div>
              <nav className="changes-files" aria-label="工作区文件树">
                <FileTree
                  nodes={treeNodes}
                  selectedPath={resolvedPath}
                  onSelect={(path) => setSelection({ path })}
                />
                {!treeNodes.length && (
                  <p className="changes-empty">{query ? '没有匹配的文件' : '目录为空'}</p>
                )}
              </nav>
            </aside>
          )
        }
      >
        <div ref={readerRef} className="changes-reader workspace-source-reader">
          {!activePath ? (
            <p className="changes-empty">从文件树或对话中的文件按钮选择文件</p>
          ) : fileQuery.isPending ? (
            <p className="changes-empty">正在读取文件内容…</p>
          ) : fileQuery.isError ? (
            <p className="changes-empty">
              {fileQuery.error instanceof Error ? fileQuery.error.message : '读取文件失败'}
            </p>
          ) : fileQuery.data?.binary ? (
            <p className="changes-empty">二进制文件，不支持文本预览</p>
          ) : fileQuery.data?.truncated ? (
            <p className="changes-empty">文件超过 512 KiB 读取上限，未加载内容</p>
          ) : text !== undefined ? (
            <CodeSnippet
              key={activePath}
              title={resolvedPath ?? activePath}
              text={text}
              presentation="file"
              lineNumbers
              wrap
              focusLines={focusLines}
            />
          ) : null}
        </div>
      </FileReaderLayout>
    </section>
  );
}
