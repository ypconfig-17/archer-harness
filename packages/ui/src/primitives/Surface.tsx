/** 按钮结构与变体改编自 shadcn/ui Base UI 版本，来源和改动见包内 THIRD_PARTY.md。 */
import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../lib/cn.js';
import { Icon } from './Icon.js';

const buttonVariants = cva(
  'cn-button group/button inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all outline-none select-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'cn-button-variant-default',
        outline: 'cn-button-variant-outline',
        secondary: 'cn-button-variant-secondary',
        ghost: 'cn-button-variant-ghost',
        destructive: 'cn-button-variant-destructive',
        'destructive-solid': 'cn-button-variant-destructive-solid',
        link: 'cn-button-variant-link',
      },
      size: {
        default: 'cn-button-size-default',
        xs: 'cn-button-size-xs',
        sm: 'cn-button-size-sm',
        lg: 'cn-button-size-lg',
        icon: 'cn-button-size-icon',
        'icon-xs': 'cn-button-size-icon-xs',
        'icon-sm': 'cn-button-size-icon-sm',
        'icon-lg': 'cn-button-size-icon-lg',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

/** 本地补充 type 默认值：桌面表单工具条里的按钮不应隐式提交。 */
export function Button({
  className,
  variant = 'default',
  size = 'default',
  type = 'button',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      type={type}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

/** 非模态浮层共享表面样式；定位与展开状态仍由入口管理。 */
export function FloatingSurface({ className = '', ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={`ui-floating-surface ${className}`} />;
}

/** 浮层标题保持一致的阅读起点；关闭策略由业务决定，保存中可禁止退出。 */
export function DialogHeader({
  title,
  titleId,
  description,
  onClose,
  closeDisabled = false,
}: {
  title: string;
  /** 公共 Dialog 用标题元素作为可访问名称，独立组合时可以省略。 */
  titleId?: string;
  description?: ReactNode;
  onClose(): void;
  closeDisabled?: boolean;
}) {
  return (
    <header className="ui-dialog-header">
      <div>
        <h2 id={titleId}>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      <button
        type="button"
        className="ui-close"
        aria-label={`关闭${title}`}
        disabled={closeDisabled}
        onClick={onClose}
      >
        <Icon name="x" />
      </button>
    </header>
  );
}

/** 操作区与字段只定义结构；提交、关闭和保存中的约束由业务维护。 */
export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="ui-dialog-actions">{children}</div>;
}

export function FormField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="ui-field">
      <span>{label}</span>
      {children}
    </label>
  );
}
