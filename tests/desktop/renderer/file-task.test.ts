/** 文件引用只形成可编辑草稿，历史来源、比较范围与当前文件必须分开。 */
import { expect, it } from 'vitest';
import { fileTaskDraft } from '../../../apps/desktop/renderer/src/lib/file-task';

it('Git 和历史审阅交接保留完整路径及来源，并要求重新读取当前内容', () => {
  const git = fileTaskDraft(
    { source: 'git', root: '/repo', path: 'src/a.ts', comparison: 'staged' },
    'verify',
  );
  expect(git).toContain('HEAD → 暂存区');
  expect(git).toContain('可能包含其他来源');
  expect(git).toContain('重新读取当前内容');
  expect(git).toContain('现有权限');
  const review = fileTaskDraft(
    { source: 'review', path: '/repo/a.ts', turnId: 'agent:t1', callId: 'write-1' },
    'modify',
  );
  expect(review).toContain('工具确认的历史修改');
  expect(review).toContain('agent:t1');
  expect(review).toContain('write-1');
  expect(review).toContain('具体修改要求：');
  expect(review).not.toContain('HEAD');
  const source = fileTaskDraft(
    { source: 'file', path: 'a\n特殊文件.ts', startLine: 4, endLine: 8 },
    'verify',
  );
  expect(source).toContain(JSON.stringify('a\n特殊文件.ts'));
  expect(source).toContain('参考行：4–8');
});
