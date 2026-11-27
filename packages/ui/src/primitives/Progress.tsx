/** 改编自 shadcn/ui Progress（基于 Base UI），仅保留进度轨道与指示器。 */
import { Progress as Primitive } from '@base-ui/react/progress';
import { cn } from '../lib/cn.js';

export function Progress({
  className,
  value,
  max = 100,
  ...props
}: Primitive.Root.Props) {
  return (
    <Primitive.Root
      data-slot="progress"
      value={value}
      max={max}
      className={cn('relative w-full', className)}
      {...props}
    >
      <Primitive.Track
        data-slot="progress-track"
        className="relative h-1 w-full overflow-hidden rounded-full bg-muted"
      >
        <Primitive.Indicator
          data-slot="progress-indicator"
          className="h-full bg-primary transition-all duration-200"
        />
      </Primitive.Track>
    </Primitive.Root>
  );
}
