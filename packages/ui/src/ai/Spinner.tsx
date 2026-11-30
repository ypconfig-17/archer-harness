/** 运行态只表达正在进行，不表示已经完成或成功。 */
export function Spinner({
  size = 'sm',
  variant = 'ring',
  label,
  className = '',
}: {
  size?: 'xs' | 'sm' | 'md';
  /** ring 用于明确等待旋转；dot 用于行内轻呼吸指示，减少长时等待的视觉躁动。 */
  variant?: 'ring' | 'dot';
  /** 独立出现时提供可读状态；旁边已有状态文字时省略。 */
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={`ui-spinner is-${size}${variant === 'dot' ? ' is-dot' : ''} ${className}`.trim()}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
