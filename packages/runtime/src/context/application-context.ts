/** ArcherContext 从 Camp 解析基础设施；不拥有或重复初始化 Provider。 */
import { ArcherError } from '@archer/contracts';
import type {
  ArcherContext,
  ArcherContextOptions,
  Camp,
  Contract,
  CapabilityRef,
  AgentJournal,
} from '@archer/contracts';
import { JOURNAL, INFERENCE } from '@archer/camp';
import { createArcherContextBuilder, createServiceToken } from './context.js';
export const ARCHER_CAMP = createServiceToken<Camp>('archer.camp');
export const ARCHER_JOURNAL = createServiceToken<AgentJournal>('archer.journal');
export const ARCHER_INFERENCE = createServiceToken<() => CapabilityRef>('archer.inference');
export const ARCHER_CLOCK = createServiceToken<() => number>('archer.clock');

function selected<I, M extends object>(
  camp: Camp,
  type: Contract<I, M>,
  ref?: CapabilityRef,
): CapabilityRef {
  if (ref) return camp.resolve(ref, type).ref;
  const candidates = camp.list(type);
  if (candidates.length !== 1)
    throw new ArcherError(
      'INVALID_ARGUMENT',
      `Contract ${type.id} requires one explicitly selected provider.`,
    );
  return candidates[0]!.ref;
}
export function createArcherContext(options: ArcherContextOptions): ArcherContext {
  const camp = options.camp;
  const journal = camp.resolve(selected(camp, JOURNAL, options.journal), JOURNAL).implementation;
  const explicitInference = options.inference;
  const initialInference = selected(camp, INFERENCE, explicitInference);
  // 显式引用锁定完整版本。默认选择只在新任务寻找启动时选中的同一能力的当前版本。
  const inference = (): CapabilityRef => {
    if (explicitInference) return structuredClone(initialInference);
    const active = camp
      .list(INFERENCE)
      .find(
        ({ ref }) =>
          ref.providerId === initialInference.providerId &&
          ref.capabilityId === initialInference.capabilityId,
      );
    if (!active)
      throw new ArcherError(
        'CAPABILITY_UNAVAILABLE',
        'Selected inference capability is unavailable.',
      );
    return active.ref;
  };
  const builder = createArcherContextBuilder({ signal: options.camp.signal })
    .provideValue(ARCHER_CAMP, options.camp)
    .provideValue(ARCHER_JOURNAL, journal)
    .provideValue(ARCHER_INFERENCE, inference)
    .provideValue(ARCHER_CLOCK, options.clock ?? (() => Date.now()));
  options.configure?.(builder);
  return builder.build();
}
