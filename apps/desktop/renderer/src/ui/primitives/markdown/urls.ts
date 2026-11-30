/**
 * 正文链接与图片的协议白名单。渲染前的 urlTransform 与图片组件都复用这里，
 * 保证任何入口（显式链接、自动链接、图片）都过同一套判断。
 */

import { isWorkspaceDownloadPath } from '@archer/contracts';

/** 逐段解码工作区链接，保留 Unicode 文件名，拒绝被编码的路径分隔符。 */
export function workspaceDownloadPath(url: string): string | undefined {
  const prefix = 'workspace:/';
  if (!url.startsWith(prefix) || /[?#]/.test(url)) return undefined;
  try {
    const segments = url.slice(prefix.length).split('/').map(decodeURIComponent);
    if (segments.some((segment) => segment.includes('/'))) return undefined;
    const path = segments.join('/');
    return isWorkspaceDownloadPath(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** 链接只允许绝对 HTTP(S)；其余协议与相对地址返回空串，由渲染层降级为纯文本。 */
export function sanitizeLinkUrl(url: string): string {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

/** 图片只允许绝对 HTTPS；返回 undefined 表示不生成可请求地址。 */
export function sanitizeImageUrl(url: string): string | undefined {
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}
