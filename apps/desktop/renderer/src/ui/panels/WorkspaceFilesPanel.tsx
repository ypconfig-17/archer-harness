/** 工作区文件浏览器：展示完整工作区目录树与带行号的源文件只读视图。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  CodeSnippet,
  FileTree,
  Icon,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  SearchInput,
  type FileTreeNode,
} from '@archer/ui';
import type { WorkspaceTreeNode } from '@archer/contracts';
import { useWorkspaceFile, useWorkspaceTree } from '../../hooks/use-workspace-files';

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
  agentId,
  initialFile,
}: {
  agentId: string;
  initialFile?: WorkspaceFileFocus;
}) {
  // 文件树默认打开，用户可通过工具栏按钮折叠或重新打开。
  const [treeOpen, setTreeOpen] = useState(true);
  const [query, setQuery] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | undefined>(initialFile?.path);
  const readerRef = useRef<HTMLDivElement>(null);

  const treeQuery = useWorkspaceTree(agentId);
  const workspaceRoot = treeQuery.data?.available ? treeQuery.data.root : undefined;

  useEffect(() => {
    if (!initialFile?.path) return;
    setSelectedPath(normalizeSelectionPath(initialFile.path, workspaceRoot));
  }, [initialFile, workspaceRoot]);

  const activePath = selectedPath
    ? normalizeSelectionPath(selectedPath, workspaceRoot)
    : undefined;
  const fileQuery = useWorkspaceFile(agentId, activePath);
  const resolvedPath = fileQuery.data?.path ?? activePath;

  // 打开带起始行号的文件时，自动滚动到对应代码行。
  useEffect(() => {
    const startLine = initialFile?.startLine;
    if (!startLine || startLine <= 1 || !fileQuery.data?.content) return;
    const container = readerRef.current;
    if (!container) return;
    const target = container.querySelectorAll<HTMLElement>('[data-slot="code-block-line"]')[
      startLine - 1
    ];
    target?.scrollIntoView({ block: 'center' });
  }, [initialFile, fileQuery.data?.content]);

  const treeNodes = useMemo(() => {
    if (!treeQuery.data?.available) return [];
    return toFileTreeNodes(treeQuery.data.nodes, query);
  }, [treeQuery.data, query]);

  const pathParts = resolvedPath?.split('/').filter(Boolean) ?? [];
  const breadcrumb = pathParts.length > 3 ? ['…', ...pathParts.slice(-3)] : pathParts;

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
    <section
      className={`changes-workspace ${treeOpen ? '' : 'tree-hidden'}`}
      aria-label="工作区文件"
    >
      <header className="changes-toolbar">
        <nav className="changes-breadcrumb" aria-label="文件路径" title={resolvedPath}>
          {resolvedPath ? (
            breadcrumb.map((part, index, parts) => (
              <span key={index} aria-current={index === parts.length - 1 ? 'page' : undefined}>
                {index > 0 && <Icon name="chevron-right" size="xs" />}
                {part}
              </span>
            ))
          ) : (
            <span>选择文件查看源码</span>
          )}
        </nav>
        <Button
          className="changes-refresh"
          variant="ghost"
          size="icon-sm"
          aria-label="刷新工作区文件树"
          title="刷新工作区文件树"
          disabled={treeQuery.isFetching}
          onClick={() => void treeQuery.refetch()}
        >
          <Icon name="refresh" size="sm" />
        </Button>
        <Button
          className="changes-tree-toggle"
          variant="ghost"
          size="icon-sm"
          aria-label={treeOpen ? '收起文件树' : '展开文件树'}
          title={treeOpen ? '收起文件树' : '展开文件树'}
          aria-expanded={treeOpen}
          aria-pressed={treeOpen}
          onClick={() => setTreeOpen(!treeOpen)}
        >
          <Icon name="folder" size="sm" />
        </Button>
      </header>
      <ResizablePanelGroup orientation="horizontal" className="changes-body">
        {treeOpen && (
          <>
            <ResizablePanel
              defaultSize="34%"
              minSize={150}
              maxSize="55%"
              className="changes-tree-panel"
            >
              <aside className="changes-outline" aria-label="工作区文件导航">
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
                    onSelect={(path) => setSelectedPath(path)}
                  />
                  {!treeNodes.length && (
                    <p className="changes-empty">{query ? '没有匹配的文件' : '目录为空'}</p>
                  )}
                </nav>
              </aside>
            </ResizablePanel>
            <ResizableHandle withHandle aria-label="调整文件树宽度" />
          </>
        )}
        <ResizablePanel minSize={180} className="changes-reader-panel">
          <div ref={readerRef} className="changes-reader">
            {!activePath ? (
              <p className="changes-empty">从左侧文件树或对话中的文件按钮选择文件</p>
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
            ) : fileQuery.data?.content !== undefined ? (
              <CodeSnippet title={fileQuery.data.path} text={fileQuery.data.content} lineNumbers />
            ) : null}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </section>
  );
}
