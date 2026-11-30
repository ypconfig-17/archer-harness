import { workspaceDownloadPath } from './urls';

interface MarkdownNode {
  type: string;
  url?: string;
  children?: MarkdownNode[];
}

/** 在通用 URL 归一化消掉父目录片段前，先校验 Markdown 中的原始文件引用。 */
export function remarkWorkspaceLinks(): (tree: MarkdownNode) => void {
  function check(node: MarkdownNode): void {
    if (
      (node.type === 'link' || node.type === 'definition') &&
      node.url?.startsWith('workspace:') &&
      !workspaceDownloadPath(node.url)
    ) {
      node.url = '';
    }
    node.children?.forEach(check);
  }
  return check;
}
