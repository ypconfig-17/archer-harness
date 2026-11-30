/** 变更入口：单文件默认展开，展开后按文件阅读并可直接打开差异。 */
import { useState } from 'react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  ScrollArea,
  Tooltip,
  type IconName,
} from '@archer/ui';
import type { TaskChangeFile } from '../../lib/task-insights';

const KIND_LABELS = { added: '新增', modified: '修改', unknown: '未知' } as const;

/** 文档类文件与代码文件使用不同图标；只按扩展名提示，不推断文件内容。 */
function fileIcon(name: string): IconName {
  return /\.(md|mdx|rst|txt)$/i.test(name) ? 'file' : 'file-plain';
}

export function FileChanges({
  files,
  note,
  defaultExpanded = files.length === 1,
  onSelect,
}: {
  files: readonly TaskChangeFile[];
  note: string;
  defaultExpanded?: boolean;
  onSelect?(path: string): void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  // 有跳转目标时行本体是按钮；没有时保持只读，避免出现无动作的按钮。
  const row = (file: TaskChangeFile) => {
    const content = (
      <>
        <ItemMedia variant="icon">
          <Icon name={fileIcon(file.name)} size="sm" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            <span className="file-changes-name">{file.name}</span>
          </ItemTitle>
          {file.directory && <ItemDescription>{file.directory}</ItemDescription>}
        </ItemContent>
        <ItemActions>
          <span className={`file-change-status is-${file.kind}`}>{KIND_LABELS[file.kind]}</span>
        </ItemActions>
      </>
    );
    // 完整路径通过悬浮提示补充；行内只显示文件名与可截断的目录。
    return (
      <Tooltip key={file.path} label={file.path}>
        {onSelect ? (
          <Item
            variant="default"
            size="xs"
            className="file-changes-row"
            render={<button type="button" />}
            onClick={() => onSelect(file.path)}
          >
            {content}
          </Item>
        ) : (
          <Item variant="default" size="xs" className="file-changes-row">
            {content}
          </Item>
        )}
      </Tooltip>
    );
  };
  return (
    <Collapsible className="file-changes" open={expanded} onOpenChange={setExpanded}>
      {/* 标题整行用于折叠；文件行以完整路径定位右栏的历史修改。 */}
      <CollapsibleTrigger className="file-changes-toggle" title={note}>
        <Icon name="chevron-right" size="xs" className="file-changes-chevron" />
        <span className="file-changes-title">文件变更</span>
        <span className="file-changes-count">{files.length} 个文件</span>
      </CollapsibleTrigger>
      {/* 折叠时按需挂载列表，展开后以有界滚动呈现全部已确认文件。 */}
      <CollapsibleContent className="file-changes-content">
        <ScrollArea className="file-changes-scroll" aria-label="变更文件列表">
          <div className="file-changes-list">{files.map(row)}</div>
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  );
}
