/** 命令免逐条确认前说明范围，菜单选择只打开确认框，默认聚焦取消。 */
import { useRef } from 'react';
import type { AuthorizationConfirmation } from '../../lib/authorization';
import { Button, Dialog, Icon } from '@archer/ui';

export function FullAccessDialog({
  sandboxed,
  target,
  onConfirm,
  onClose,
}: {
  sandboxed: boolean;
  target: AuthorizationConfirmation | null;
  onConfirm(): void;
  onClose(): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={() => onClose()}
      title="免逐条确认 Shell 命令？"
      size="small"
      initialFocus={cancel}
      className="full-access-dialog"
      actions={
        <>
          <Button ref={cancel} variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="default" onClick={onConfirm}>
            {target?.approveCurrentCommand ? '启用并授权当前命令' : '启用免逐条确认'}
          </Button>
        </>
      }
    >
      <div className="full-access-description">
        <p className="full-access-warning">
          <Icon name="alert" size="sm" />
          <span>
            {sandboxed
              ? 'Shell 沙箱继续生效。工作区外写入和网络访问受限，命令仍可读取宿主允许访问的文件。'
              : '命令可能访问工作区外的文件和网络，实际范围由执行服务决定。'}
          </span>
        </p>
        <dl className="full-access-scope">
          <dt>生效范围</dt>
          <dd>{target ? '当前任务及此项目后续任务' : '此项目后续发送的任务'}，直到你切换模式。</dd>
        </dl>
        {target?.approveCurrentCommand && (
          <p className="full-access-current">
            <Icon name="terminal" size="sm" />
            同时授权当前等待确认的命令。
          </p>
        )}
        <p className="full-access-note">
          其他已排队或运行中的任务沿用原命令模式。文件工具保留现有访问范围。
        </p>
      </div>
    </Dialog>
  );
}
