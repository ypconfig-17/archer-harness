/**
 * Archer Runtime — 记忆写入门控 CallHook 与跨会话延迟反馈跟踪器
 *
 * 1. 路径 A 拦截 memory:remember：拒绝时返回 skipped 成功回执避免模型重试；
 *    放行时将 cognition.decide() 返回的 sampleToken 内部透传给 memory 持久化。
 * 2. 召回反馈闭环：INFERENCE_PREPARE 命中记忆后，由宿主侧读取内部 trace.cognitionToken
 *    （不进入模型上下文）。若同会话后续触发 forget/revise 则上报负反馈 (0)；
 *    若 Turn 无错顺利完成则上报正反馈 (1)。
 */

import { TOOL } from '@archer/camp';
import type {
  Camp,
  JsonObject,
  JsonValue,
  MemoryReadResult,
  Workspace,
} from '@archer/contracts';
import type { SessionTurn } from '@archer/agent';
import type { CallHook, CallHookLogger, CognitionGatePort } from '@archer/handler';

const KIND_SCORE: Record<string, number> = {
  procedural: 1,
  semantic: 0.6,
  episodic: 0.3,
};

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractMemoryFeatures(input: JsonValue): {
  features: Record<string, number>;
  userText?: string;
} {
  if (!isPlainObject(input)) {
    return {
      features: {
        contentLengthLog: 0,
        hasTags: 0,
        isPinned: 0,
        hasKey: 0,
        kindScore: 0.6,
      },
    };
  }
  const content = typeof input.content === 'string' ? input.content : '';
  const tags = Array.isArray(input.tags) ? input.tags : [];
  const pinned = input.pinned === true ? 1 : 0;
  const hasKey = typeof input.key === 'string' && input.key.trim().length > 0 ? 1 : 0;
  const kind = typeof input.kind === 'string' ? input.kind : 'semantic';

  return {
    features: {
      contentLengthLog: Math.log1p(content.length),
      hasTags: tags.length > 0 ? 1 : 0,
      isPinned: pinned,
      hasKey,
      kindScore: KIND_SCORE[kind] ?? 0.6,
    },
    ...(content ? { userText: content.slice(0, 512) } : {}),
  };
}

export interface MemoryCognitionTrackerOptions {
  readonly cognition: CognitionGatePort;
  readonly logger?: CallHookLogger;
}

export class MemoryCognitionTracker {
  private readonly cognition: CognitionGatePort;
  private readonly logger: CallHookLogger;
  /** 每个 agentId 当前待结算的已召回记忆：memoryId -> sampleToken */
  private readonly recalledByAgent = new Map<string, Map<string, string>>();

  constructor(options: MemoryCognitionTrackerOptions) {
    this.cognition = options.cognition;
    this.logger = options.logger ?? {
      warn(message, details) {
        console.warn(message, details);
      },
    };
  }

  /** 创建挂载到 CallHandler 的记忆门控与负反馈观测 CallHook。 */
  createCallHook(): CallHook {
    return {
      name: 'memory.write-gate',
      before: async ({ effect, target, context }) => {
        if (target.ref.providerId !== 'memory' || target.ref.capabilityId !== 'remember') {
          return;
        }
        const { features, userText } = extractMemoryFeatures(effect.input);
        const decision = await this.cognition.decide({
          gateId: 'memory.write',
          sessionId: context.agentId,
          features,
          ...(userText ? { text: { userText } } : {}),
          fallbackAllow: true,
        });
        if (!decision.allow) {
          return {
            action: 'skip',
            result: {
              value: {
                status: 'skipped',
                reason: 'Filtered by memory.write cognition gate.',
              },
              modelContent: 'Memory write skipped (filtered by cognition gate).',
            },
          };
        }
        if (decision.sampleToken && isPlainObject(effect.input)) {
          return {
            action: 'allow',
            input: {
              ...effect.input,
              cognitionToken: decision.sampleToken,
            },
          };
        }
      },
      after: async ({ target, input, context }) => {
        if (
          target.ref.providerId !== 'memory' ||
          (target.ref.capabilityId !== 'forget' && target.ref.capabilityId !== 'revise')
        ) {
          return;
        }
        if (!isPlainObject(input) || typeof input.id !== 'string') return;
        const recalled = this.recalledByAgent.get(context.agentId);
        const token = recalled?.get(input.id);
        if (!token) return;

        recalled!.delete(input.id);
        await this.cognition.feedback({
          gateId: 'memory.write',
          sampleToken: token,
          actual: 0,
        });
      },
    };
  }

  /**
   * 宿主侧在 INFERENCE_PREPARE 返回记忆命中列表后，
   * 通过无 call 上下文的 memory:get 内部读取 trace.cognitionToken（绝不注入模型上下文）。
   */
  async recordRecalledFromPreparation(params: {
    readonly agentId: string;
    readonly camp: Camp;
    readonly providerId: string;
    readonly preparationValue: JsonValue;
    readonly workspace?: Workspace;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const { agentId, camp, providerId, preparationValue, workspace, signal } = params;
    if (!isPlainObject(preparationValue) || !Array.isArray(preparationValue.matches)) return;

    const matchIds = preparationValue.matches
      .map((item) => (isPlainObject(item) && typeof item.id === 'string' ? item.id : null))
      .filter((id): id is string => id !== null);
    if (matchIds.length === 0) return;

    const getTool = camp
      .list(TOOL)
      .find(
        (item) => item.ref.providerId === providerId && item.ref.capabilityId === 'get',
      );
    if (!getTool) return;

    const release = camp.acquire();
    try {
      const { implementation } = camp.resolve(getTool.ref, TOOL);
      let agentMap = this.recalledByAgent.get(agentId);
      for (const id of matchIds) {
        if (signal.aborted) break;
        const scopeArgs: JsonObject = workspace ? { id, scope: 'project' } : { id, scope: 'personal' };
        let readResult: MemoryReadResult | null = null;
        try {
          readResult = (await implementation.invoke(scopeArgs, {
            signal,
            ...(workspace ? { workspace } : {}),
          })) as unknown as MemoryReadResult;
          if (!readResult?.trace && workspace) {
            readResult = (await implementation.invoke(
              { id, scope: 'personal' },
              { signal, workspace },
            )) as unknown as MemoryReadResult;
          }
        } catch (error) {
          this.logger.warn('[MemoryCognition] 读取召回记忆内部 token 失败（已忽略）', {
            agentId,
            memoryId: id,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const token = readResult?.trace?.cognitionToken;
        if (typeof token === 'string' && token.length > 0) {
          if (!agentMap) {
            agentMap = new Map();
            this.recalledByAgent.set(agentId, agentMap);
          }
          agentMap.set(id, token);
        }
      }
    } finally {
      release();
    }
  }

  /**
   * Turn 终态结算：
   * - 若 Turn 无工具错误顺利完成，对尚未被否定的已召回记忆上报正反馈 (actual: 1)；
   * - 无论成功与否均清空本轮召回跟踪表。
   */
  async settleTurnTerminal(params: {
    readonly agentId: string;
    readonly turn?: SessionTurn;
    readonly status: 'turn.completed' | 'turn.failed' | 'turn.cancelled';
  }): Promise<void> {
    const { agentId, turn, status } = params;
    const recalled = this.recalledByAgent.get(agentId);
    if (!recalled || recalled.size === 0) return;

    const tokens = [...recalled.entries()];
    this.recalledByAgent.delete(agentId);

    if (status !== 'turn.completed' || !turn) return;

    const hasToolFailure = turn.effects.some(
      (effect) =>
        effect.status === 'failed' ||
        (effect.result && 'isError' in effect.result && effect.result.isError === true),
    );
    if (hasToolFailure) return;

    for (const [memoryId, sampleToken] of tokens) {
      try {
        await this.cognition.feedback({
          gateId: 'memory.write',
          sampleToken,
          actual: 1,
        });
      } catch (error) {
        this.logger.warn('[MemoryCognition] 记忆召回正反馈失败（已隔离）', {
          agentId,
          memoryId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
