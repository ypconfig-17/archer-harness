/**
 * Archer Harness — Camp 受限能力视图裁剪
 *
 * 从已有 Camp 派生只读或受限子集视图，用于子 Agent 或低权限场景的硬隔离：
 * 不仅在 list/providers 中隐藏能力，还在 resolve 边界拦截越权引用。
 */

import { ArcherError } from '@archer/contracts';
import type {
  Camp,
  CampScopePolicy,
  CapabilityRef,
  Contract,
  ProviderInfo,
  ToolMetadata,
} from '@archer/contracts';

export type { CampScopePolicy } from '@archer/contracts';

function capabilityKey(ref: Pick<CapabilityRef, 'providerId' | 'capabilityId'>): string {
  return `${ref.providerId}:${ref.capabilityId}`;
}

function isDescriptorAllowed(
  descriptor: { ref: CapabilityRef; metadata: object },
  policy: CampScopePolicy,
  allowProviders: ReadonlySet<string> | null,
  allowCapabilities: ReadonlySet<string> | null,
  denyCapabilities: ReadonlySet<string>,
): boolean {
  const { ref, metadata } = descriptor;
  if (allowProviders && !allowProviders.has(ref.providerId)) return false;
  const key = capabilityKey(ref);
  if (denyCapabilities.has(key)) return false;
  if (allowCapabilities && !allowCapabilities.has(key)) return false;

  if (policy.hideSkills && ref.contractId === 'archer.skill@1') {
    return false;
  }
  if (policy.readOnlyTools && ref.contractId === 'archer.tool@1') {
    const toolMeta = metadata as Partial<ToolMetadata>;
    if (toolMeta.execution !== 'read' || toolMeta.interaction === 'human') {
      return false;
    }
  }
  return true;
}

/**
 * 基于父 Camp 创建一个受限只读视图：
 * - 不拥有父容器资源，close() 为空操作；
 * - 借用计数（acquire）直接透传给父 Camp，保护底层共享资源生命周期；
 * - 拒绝 refreshProvider，防止低权限视图篡改父容器声明。
 */
export function scopeCamp(parent: Camp, policy: CampScopePolicy): Camp {
  const allowProviders = policy.allowProviders ? new Set(policy.allowProviders) : null;
  const allowCapabilities = policy.allowCapabilities ? new Set(policy.allowCapabilities) : null;
  const denyCapabilities = new Set(policy.denyCapabilities ?? []);

  const allowed = (descriptor: { ref: CapabilityRef; metadata: object }): boolean =>
    isDescriptorAllowed(descriptor, policy, allowProviders, allowCapabilities, denyCapabilities);

  return {
    get signal() {
      return parent.signal;
    },
    providers(): readonly ProviderInfo[] {
      const result: ProviderInfo[] = [];
      for (const info of parent.providers()) {
        if (allowProviders && !allowProviders.has(info.id)) continue;
        const capabilities = info.capabilities.filter((cap) => allowed(cap));
        if (capabilities.length === 0) continue;
        result.push({
          id: info.id,
          identity: info.identity,
          capabilities,
        });
      }
      return result;
    },
    list<I, M extends object>(contract: Contract<I, M>) {
      return parent.list(contract).filter(allowed);
    },
    resolve<I, M extends object>(ref: CapabilityRef, contract: Contract<I, M>) {
      // 父 Camp 可能保留已退役版本；裁剪必须依据该版本的声明。
      const resolved = parent.resolve(ref, contract);
      if (!allowed(resolved)) {
        throw new ArcherError(
          'CAPABILITY_UNAVAILABLE',
          'Capability is outside the scoped Camp view.',
          {
            providerId: ref.providerId,
            capabilityId: ref.capabilityId,
          },
        );
      }
      return resolved;
    },
    acquire() {
      return parent.acquire();
    },
    async refreshProvider() {
      throw new ArcherError(
        'PERMISSION_DENIED',
        'Scoped Camp view cannot refresh parent providers.',
      );
    },
    async close() {
      // 借用视图不拥有父容器资源，关闭父容器由宿主负责。
    },
  };
}

/** 对能力声明取交集；空集合禁止全部，缺省表示未额外限制，布尔约束只能收紧。 */
export function intersectScope(
  parent: CampScopePolicy = {},
  requested: CampScopePolicy = {},
): CampScopePolicy {
  const intersect = (a?: readonly string[], b?: readonly string[]) =>
    a === undefined
      ? b === undefined
        ? undefined
        : [...b]
      : b === undefined
        ? [...a]
        : a.filter((item) => b.includes(item));
  const allowProviders = intersect(parent.allowProviders, requested.allowProviders);
  const allowCapabilities = intersect(parent.allowCapabilities, requested.allowCapabilities);
  return {
    ...(allowProviders === undefined ? {} : { allowProviders }),
    ...(allowCapabilities === undefined ? {} : { allowCapabilities }),
    denyCapabilities: [
      ...new Set([...(parent.denyCapabilities ?? []), ...(requested.denyCapabilities ?? [])]),
    ],
    readOnlyTools: parent.readOnlyTools === true || requested.readOnlyTools === true,
    hideSkills: parent.hideSkills === true || requested.hideSkills === true,
  };
}
