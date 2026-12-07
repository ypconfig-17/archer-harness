/** 文件阅读工具栏复用公共菜单，只把引用加入草稿，不直接提交或执行。 */
import {
  Button,
  Icon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@archer/ui';
import type { FileTaskIntent, FileTaskReference } from '../../lib/file-task';

export interface FileTaskProps {
  fileTaskDisabled?: boolean;
  onFileTask?(reference: FileTaskReference, intent: FileTaskIntent): void;
}
export function FileTaskMenu({
  reference,
  onFileTask,
  fileTaskDisabled,
}: FileTaskProps & { reference: FileTaskReference }) {
  if (!onFileTask) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            disabled={fileTaskDisabled}
            variant="ghost"
            size="icon-sm"
            aria-label="针对文件发起任务"
            title="针对文件发起任务"
          />
        }
      >
        <Icon name="compose" size="sm" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => onFileTask(reference, 'modify')}>
          继续修改
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onFileTask(reference, 'verify')}>
          检查与验证
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
