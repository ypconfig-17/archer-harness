/**
 * 桌面端 Agent 命名与默认指令。
 */

export const DEFAULT_INSTRUCTIONS =
  "Follow the user's request and any applicable project guidance.";

export function workspaceSlug(workspace: string): string {
  const segments = workspace.replace(/\/+$/, '').split('/');
  const base = segments[segments.length - 1] || 'workspace';
  const slug = base.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return slug.slice(0, 48) || 'workspace';
}

export function newAgentId(workspace: string): string {
  return `chat-${workspaceSlug(workspace)}-${crypto.randomUUID()}`;
}
