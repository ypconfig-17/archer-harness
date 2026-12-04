import { FileTaskMenu, type FileTaskProps } from './FileTaskMenu';
/** 变更工作区只读取工具确认的历史内容，不读取或推测当前磁盘状态。 */
import { useEffect, useId, useMemo, useState } from 'react';
import { diffLines } from 'diff';
import type { EffectEntry } from '../../lib/conversation';
import { fileChange } from '../../lib/operation';
import { taskChanges } from '../../lib/task-insights';
import { CodeBlockCopyButton, HistoricalDiff, Icon, SearchInput } from '@archer/ui';
import { useReviewScroll } from '../../hooks/use-review-scroll';
import { changeTree } from '../../lib/change-tree';
import { ChangeFileTree } from './ChangeFileTree';
import { FileTreeToggle } from './FileTreeToggle';
import { FileBreadcrumb, FileReaderLayout } from './FileReaderLayout';

export function ChangesPanel({
  onFileTask,
  fileTaskDisabled,
  entries,
  hasEarlier,
  initialFile,
  initialTreeOpen = !initialFile,
}: FileTaskProps & {
  entries: readonly EffectEntry[];
  hasEarlier: boolean;
  /** 对话中的文件行传入；对象身份每次点击都会更新，便于重新定位同一文件。 */
  initialFile?: { path: string; turnId?: string };
  initialTreeOpen?: boolean;
}) {
  const [query, setQuery] = useState('');
  // 从回执定位时先给差异完整宽度，手动开关目录不改变选择。
  const [treeOpen, setTreeOpen] = useState(initialTreeOpen);
  const treeId = useId();
  const turnId = entries[0]?.turnId;
  const [selection, setSelection] = useState<{ turnId: string; path: string } | null>(
    initialFile && turnId ? { turnId: initialFile.turnId ?? turnId, path: initialFile.path } : null,
  );
  // 从对话文件行进入时直接选中该文件；用户随后可在树中切换，定位只响应新的传入对象。
  useEffect(() => {
    if (initialFile && turnId) {
      setSelection({ turnId: initialFile.turnId ?? turnId, path: initialFile.path });
    }
  }, [initialFile, turnId]);
  const files = useMemo(() => {
    const grouped = new Map<string, ReturnType<typeof taskChanges>>();
    for (const change of taskChanges(entries)) {
      const segments = grouped.get(change.path) ?? [];
      segments.push(change);
      grouped.set(change.path, segments);
    }
    return [...grouped].map(([path, segments]) => {
      const parts = segments.flatMap((change) =>
        change.before === undefined ? [] : diffLines(change.before ?? '', change.after),
      );
      return {
        path,
        segments,
        known: segments.every((change) => change.before !== undefined),
        added: parts.reduce((sum, part) => sum + (part.added ? (part.count ?? 0) : 0), 0),
        removed: parts.reduce((sum, part) => sum + (part.removed ? (part.count ?? 0) : 0), 0),
      };
    });
  }, [entries]);
  const visible = files.filter((file) =>
    file.path.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );
  // 历史任务与当前任务的同名文件不能共享选择；筛选也不隐藏仍在阅读的内容。
  const selected =
    files.find((file) => selection?.turnId === turnId && file.path === selection.path) ?? files[0];
  const reader = useReviewScroll(JSON.stringify([turnId, selected?.path]));
  const tree = changeTree(visible.map((file) => file.path));
  // 不连续的片段只采用最新快照，不拼接出没有记录的净差异。
  const latest = selected?.segments.at(-1);
  // 交接只引用真实的最新写入调用，让模型可按 callId 重读历史，不附带整份旧文件。
  const latestCall = [...entries]
    .reverse()
    .find((entry) => entry.effect?.type === 'CALL' && fileChange(entry)?.path === selected?.path);
  const callId = latestCall?.effect?.type === 'CALL' ? latestCall.effect.toolCallId : undefined;
  const selectFile = (path: string) => {
    setSelection({ turnId: turnId!, path });
  };
  // 没有变更对象时只呈现一个空态，不保留无效筛选和空阅读双栏。
  if (!files.length)
    return (
      <section className="changes-empty-workspace" aria-label="本轮历史修改">
        <Icon name="file" size="lg" />
        <h3>暂无文件变更</h3>
        <p>本轮暂无工具确认的文件修改</p>
        {hasEarlier && <small>更早记录尚未全部加载</small>}
      </section>
    );
  return (
    <section className="changes-workspace" aria-label="本轮历史修改">
      <header className="changes-toolbar">
        <FileBreadcrumb path={selected?.path} placeholder="本轮修改" />
        {selected?.known ? (
          <span className="changes-count">
            <span className="change-added">+{selected.added}</span>
            <span className="change-removed">−{selected.removed}</span>
          </span>
        ) : (
          <small className="changes-toolbar-note">行数未知</small>
        )}
        {latest && (
          <CodeBlockCopyButton
            key={latest.path}
            value={latest.after}
            size="icon-sm"
            title="复制文件内容"
          />
        )}
        {selected && (
          <FileTaskMenu
            fileTaskDisabled={fileTaskDisabled}
            onFileTask={onFileTask}
            reference={{
              path: selected.path,
              source: 'review',
              turnId: latestCall?.turnId ?? turnId,
              ...(callId ? { callId } : {}),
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
            <aside id={treeId} className="changes-outline" aria-label="修改文件导航">
              <SearchInput
                className="changes-search"
                aria-label="筛选变更文件"
                placeholder="筛选文件…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <div className="changes-scope">
                <span>本轮已确认修改</span>
                <span>{files.length} 个文件</span>
              </div>
              <nav className="changes-files" aria-label="已修改文件">
                <ChangeFileTree nodes={tree} selected={selected?.path} onSelect={selectFile} />
                {!visible.length && (
                  <p className="changes-empty">
                    {files.length ? '没有匹配的文件' : '暂无修改文件'}
                  </p>
                )}
              </nav>
            </aside>
          )
        }
      >
        <div ref={reader} className="changes-reader" key={`${turnId}:${selected?.path}`}>
          {selected && latest ? (
            <>
              {latest.before === undefined && (
                <p className="changes-segment">未记录原文，仅展示最新已写入内容</p>
              )}
              {selected.segments.length > 1 && (
                <p className="changes-segment">展示最新记录，早先内容不合并为净差异</p>
              )}
              <HistoricalDiff
                path={latest.path}
                before={latest.before === null ? '' : latest.before}
                after={latest.after}
                presentation="file"
              />
            </>
          ) : (
            <p className="changes-empty">本轮暂无工具确认的文件修改</p>
          )}
        </div>
      </FileReaderLayout>
      <footer>仅展示工具确认的历史修改{hasEarlier ? ' · 更早记录尚未全部加载' : ''}</footer>
    </section>
  );
}
