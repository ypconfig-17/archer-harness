import { Button, Icon, Tooltip } from '@archer/ui';

/** 路径栏的按钮只控制文件导航，图标朝向目录所在的右侧。 */
export function FileTreeToggle({
  expanded,
  treeId,
  onToggle,
}: {
  expanded: boolean;
  treeId: string;
  onToggle(): void;
}) {
  const label = expanded ? '收起文件树' : '展开文件树';
  return (
    <Tooltip label={label} side="bottom">
      <Button
        variant={expanded ? 'secondary' : 'ghost'}
        size="icon-sm"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={expanded ? treeId : undefined}
        onClick={onToggle}
      >
        <Icon name="panel" className="changes-tree-icon" />
      </Button>
    </Tooltip>
  );
}
