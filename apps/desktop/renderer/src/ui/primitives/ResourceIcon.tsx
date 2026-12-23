/** 图标映射仅为本地展示，不把装饰分类当作能力事实；记忆与子 Agent 来源使用统一语义图标。 */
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
  if (providerId === 'memory') {
    return (
      <span className="resource-artwork-glyph" aria-hidden="true">
        <Icon name="brain" size="md" />
      </span>
    );
  }
  if (providerId === 'subagent') {
    return (
      <span className="resource-artwork-glyph" aria-hidden="true">
        <Icon name={capability ? 'git-branch' : 'robot'} size="md" />
      </span>
    );
  }
  if (providerId === 'sandbox' || capability?.ref.contractId === 'archer.sandbox@1') {
    return (
      <span className="resource-artwork-glyph" aria-hidden="true">
        <Icon name="shield-outline" size="md" />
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
