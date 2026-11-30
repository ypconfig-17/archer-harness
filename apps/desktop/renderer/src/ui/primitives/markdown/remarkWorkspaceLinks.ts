import { isWorkspaceDownloadPath } from '@archer/contracts';
import { workspaceDownloadPath } from './urls';

interface MarkdownNode {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
}

const deliverableExtension = /\.(?:pptx?|docx?|xlsx?|pdf|csv|zip|png|jpe?g|webp|gif|svg)$/i;

/** 行内代码必须给出相对位置，只有文件名时不猜测位于根目录还是子目录。 */
function inlineDeliverable(node: MarkdownNode): MarkdownNode {
  if (node.type !== 'inlineCode' || !node.value?.includes('/')) return node;
  const value = node.value;
  const path = value.startsWith('./') ? value.slice(2) : value;
  if (path.includes(':') || !deliverableExtension.test(path) || !isWorkspaceDownloadPath(path)) {
    return node;
  }
  return {
    type: 'link',
    url: `workspace:/${path.split('/').map(encodeURIComponent).join('/')}`,
    children: [{ type: 'text', value }],
  };
}

/** 显式引用与常见成品路径走同一个文件入口，通用 URL 归一化前先检查原始目标。 */
export function remarkWorkspaceLinks(): (tree: MarkdownNode) => void {
  function check(node: MarkdownNode): void {
    if (
      (node.type === 'link' || node.type === 'definition') &&
      node.url?.startsWith('workspace:') &&
      !workspaceDownloadPath(node.url)
    ) {
      node.url = '';
    }
    if (node.type === 'link' || node.type === 'linkReference' || !node.children) return;
    // 已有链接内的行内代码仍是标签，避免生成嵌套文件按钮。
    node.children = node.children.map((child) => {
      const projected = inlineDeliverable(child);
      check(projected);
      return projected;
    });
  }
  return check;
}
