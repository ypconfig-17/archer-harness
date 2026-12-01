import { useRef } from 'react';
import { Dialog } from './Dialog.js';
import { Button } from './Surface.js';

/** 危险确认复用公共 Dialog，统一焦点约束、遮罩、关闭与内容滚动。 */
export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm(): void;
  onClose(): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      description={description}
      size="medium"
      initialFocus={cancel}
      actions={
        <>
          <Button ref={cancel} variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="destructive-solid" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    />
  );
}
