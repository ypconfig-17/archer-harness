import type { ReactNode } from 'react';
import { Icon, ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@archer/ui';

/** 路径过长时优先保住文件名和操作区，完整路径由原生提示提供。 */
export function FileBreadcrumb({ path, placeholder }: { path?: string; placeholder: string }) {
  const parts = path?.split(/[\\/]/).filter(Boolean) ?? [];
  const name = parts.pop();
  const parent = parts.length > 3 ? ['…', ...parts.slice(-3)] : parts;

  return (
    <nav className="changes-breadcrumb" aria-label="文件路径" title={path}>
      {name ? (
        <>
          {parent.length > 0 && (
            <div className="changes-breadcrumb-parent" aria-hidden="true">
              {parent.map((part, index) => (
                <span key={index}>
                  {part}
                  <Icon name="chevron-right" size="xs" />
                </span>
              ))}
            </div>
          )}
          <span className="changes-breadcrumb-file" aria-current="page">
            {name}
          </span>
        </>
      ) : (
        <span className="changes-breadcrumb-file">{placeholder}</span>
      )}
    </nav>
  );
}

/** 目录从右侧占用宽度。分栏禁止额外的滚动层，代码按阅读宽度折行。 */
export function FileReaderLayout({ tree, children }: { tree: ReactNode; children: ReactNode }) {
  return (
    <ResizablePanelGroup orientation="horizontal" className="changes-body">
      <ResizablePanel minSize={180} className="changes-reader-panel" style={{ overflow: 'hidden' }}>
        {children}
      </ResizablePanel>
      {tree && (
        <>
          <ResizableHandle withHandle aria-label="调整文件树宽度" />
          <ResizablePanel
            defaultSize="32%"
            minSize={140}
            maxSize="50%"
            className="changes-tree-panel"
          >
            {tree}
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  );
}
