/** 文件交接只是可编辑用户草稿；来源与当前磁盘分开，不能授予额外执行权限。 */
export interface FileTaskReference {
  path: string;
  source: 'file' | 'review' | 'git';
  root?: string;
  turnId?: string;
  callId?: string;
  comparison?: 'all' | 'staged' | 'unstaged';
  startLine?: number;
  endLine?: number;
}
export type FileTaskIntent = 'modify' | 'verify';

export function fileTaskDraft(reference: FileTaskReference, intent: FileTaskIntent): string {
  const sources = {
    file: '工作区文件',
    review: '工具确认的历史修改',
    git: '本地 Git 变更（可能包含其他来源的改动）',
  };
  const comparisons = {
    all: 'HEAD → 工作区',
    staged: 'HEAD → 暂存区',
    unstaged: '暂存区 → 工作区',
  };
  const lines = [
    intent === 'modify'
      ? '请针对以下文件继续修改，并验证修改结果。'
      : '请检查以下文件的相关改动，并进行必要验证，说明发现的问题与未验证的限制。',
    `文件路径：${JSON.stringify(reference.path)}`,
    `参考来源：${sources[reference.source]}`,
  ];
  if (reference.root) lines.push(`工作目录：${JSON.stringify(reference.root)}`);
  if (reference.turnId) lines.push(`历史任务：${JSON.stringify(reference.turnId)}`);
  if (reference.callId) lines.push(`历史工具调用：${JSON.stringify(reference.callId)}`);
  if (reference.comparison) lines.push(`比较范围：${comparisons[reference.comparison]}`);
  if (reference.startLine)
    lines.push(`参考行：${reference.startLine}–${reference.endLine ?? reference.startLine}`);
  lines.push(
    '请先重新读取当前内容；以上阅读位置和历史记录不保证仍与磁盘一致，沿用本次任务的现有权限。',
  );
  if (intent === 'modify') lines.push('具体修改要求：');
  return lines.join('\n');
}
