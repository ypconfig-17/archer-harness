import { Progress } from '@archer/ui';

export default function Example({ state = 'default' }: { state?: string }) {
  const value = state === 'unknown' ? null : state === 'completed' ? 4 : 2;
  return <Progress aria-label="已完成步骤" max={4} value={value} />;
}
