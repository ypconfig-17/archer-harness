/** 图标映射仅为本地展示，不把装饰分类当作能力事实；记忆来源使用统一大脑图标。 */
import type { CSSProperties } from 'react';
import type { CapabilityDescriptor } from '@archer/contracts';
import { Icon } from '@archer/ui';
import { resourceArtwork } from '../../lib/resource-artwork';

export function ResourceIcon({
  providerId,
  capability,
}: {
  providerId: string;
  capability?: CapabilityDescriptor;
}) {
  if (providerId === 'memory' || providerId === 'cognition') {
    return (
      <span className="resource-artwork-glyph" aria-hidden="true">
        <Icon name="brain" size="md" />
      </span>
    );
  }
  const [column, row] = resourceArtwork(providerId, capability);
  return (
    <span
      className="resource-artwork"
      aria-hidden="true"
      style={
        {
          '--artwork-column': column,
          '--artwork-row': row,
        } as CSSProperties
      }
    />
  );
}
