import { useState, type CSSProperties } from 'react';
import { Button, Popover, Progress } from '@archer/ui';

/** 显示最近一次有计量的推理记录，草稿和当前所选模型不参与计算。 */
export function ComposerContextUsage({
  usage,
  compactDisabled,
  onCompact,
}: {
  usage?: { used: number; limit: number };
  compactDisabled: boolean;
  onCompact(): void;
}) {
  const [open, setOpen] = useState(false);
  const percent = usage ? Math.min(100, Math.round((usage.used / usage.limit) * 100)) : undefined;
  const label = percent === undefined ? '上下文' : `上下文 ${percent}%`;
  return (
    <Popover
      label="上下文用量"
      side="top"
      className="composer-context-popover"
      open={open}
      onOpenChange={setOpen}
      trigger={(props) => (
        <Button {...props} variant="ghost" size="xs" className="composer-picker">
          <span
            className="composer-context-ring"
            aria-hidden="true"
            style={{ '--context-usage': `${percent ?? 0}%` } as CSSProperties}
          />
          <span>{label}</span>
        </Button>
      )}
    >
      <p>最近一次有用量记录的推理</p>
      {usage ? (
        <>
          <p className="composer-context-count">
            {usage.used.toLocaleString()} / {usage.limit.toLocaleString()} 输入 Token
          </p>
          <Progress aria-label="最近一次推理的输入额度占用" value={percent ?? null} />
        </>
      ) : (
        <p className="composer-context-count">暂无用量记录</p>
      )}
      <Button
        variant="secondary"
        size="sm"
        disabled={compactDisabled}
        onClick={() => {
          setOpen(false);
          onCompact();
        }}
      >
        整理上下文
      </Button>
    </Popover>
  );
}
