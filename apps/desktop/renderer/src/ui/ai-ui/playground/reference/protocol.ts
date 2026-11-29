export type SampleState = 'running' | 'completed' | 'error';
export interface ReferenceConfig {
  type: 'archer-reference-config';
  appearance: 'light' | 'dark';
  state: SampleState;
}

/** 官方样板只跟随明暗与演示状态，始终使用自己的色值和组件尺寸。 */
export function isReferenceConfig(value: unknown): value is ReferenceConfig {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<ReferenceConfig>;
  return (
    v.type === 'archer-reference-config' &&
    (v.appearance === 'light' || v.appearance === 'dark') &&
    (v.state === 'running' || v.state === 'completed' || v.state === 'error')
  );
}
