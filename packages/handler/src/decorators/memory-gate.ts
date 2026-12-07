/**
 * 记忆写入门控装饰器（memory.write-gate）：
 *
 * 1. 拦截 memory:remember：
 *    - 拒绝时短路返回 skipped 成功回执，避免模型误以为出错而反复重试；
 *    - 放行时将 cognition.decide() 返回的 sampleToken 内部注入入参透传持久化。
 * 2. 观测 memory:forget / memory:revise：
 *    - 若同会话对已召回的记忆执行了否定或修订，立即上报负反馈 (actual: 0)。
 *
 * 本模块只依赖 CognitionGatePort 与纯内存召回表，不依赖 @archer/camp 或 @archer/cognition。
 */

import type { CallEffect, JsonObject, JsonValue } from '@archer/contracts';
import type { Decorator, SessionEffectOutcome } from '@archer/agent';
import type { CognitionGatePort } from '../context/compaction-gate.js';
import type { DecoratorLogger, HandlerContext } from '../types.js';

const KIND_SCORE: Record<string, number> = {
  procedural: 1,
  semantic: 0.6,
  episodic: 0.3,
};

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 从 remember 工具入参提取 L1 数值特征与有界文本参考。 */
export function extractMemoryFeatures(input: JsonValue): {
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

export interface MemoryWriteDecoratorOptions {
  readonly agentId: string;
  readonly cognition: CognitionGatePort;
  /** 每个 agentId 当前待结算的已召回记忆：memoryId -> sampleToken */
  readonly recalledByAgent: Map<string, Map<string, string>>;
  readonly logger?: DecoratorLogger;
}

async function gateRememberCall(
  effect: CallEffect,
  agentId: string,
  cognition: CognitionGatePort,
): Promise<{ readonly effect: CallEffect; readonly outcome?: SessionEffectOutcome }> {
  if (effect.target.providerId !== 'memory' || effect.target.capabilityId !== 'remember') {
    return { effect };
  }

  const { features, userText } = extractMemoryFeatures(effect.input);
  const decision = await cognition.decide({
    gateId: 'memory.write',
    sessionId: agentId,
    features,
    ...(userText ? { text: { userText } } : {}),
    fallbackAllow: true,
  });

  if (!decision.allow) {
    return {
      effect,
      outcome: {
        status: 'completed',
        result: {
          value: {
            status: 'skipped',
            reason: 'Filtered by memory.write cognition gate.',
          },
          modelContent: 'Memory write skipped (filtered by cognition gate).',
        },
        durationMs: 0,
      },
    };
  }

  if (decision.sampleToken && isPlainObject(effect.input)) {
    return {
      effect: {
        ...effect,
        input: {
          ...effect.input,
          cognitionToken: decision.sampleToken,
        },
      },
    };
  }

  return { effect };
}

async function observeMutationFeedback(params: {
  readonly effect: CallEffect;
  readonly outcome: SessionEffectOutcome | null;
  readonly operationId: string;
  readonly agentId: string;
  readonly cognition: CognitionGatePort;
  readonly recalledByAgent: Map<string, Map<string, string>>;
  readonly logger?: DecoratorLogger;
}): Promise<void> {
  const { effect, outcome, operationId, agentId, cognition, recalledByAgent, logger } = params;
  if (
    effect.target.providerId !== 'memory' ||
    (effect.target.capabilityId !== 'forget' && effect.target.capabilityId !== 'revise') ||
    outcome?.status !== 'completed' ||
    !isPlainObject(effect.input) ||
    typeof effect.input.id !== 'string'
  ) {
    return;
  }

  const recalled = recalledByAgent.get(agentId);
  const token = recalled?.get(effect.input.id);
  if (!token) return;

  recalled!.delete(effect.input.id);
  try {
    await cognition.feedback({
      gateId: 'memory.write',
      sampleToken: token,
      actual: 0,
    });
  } catch (error) {
    const targetLogger = logger;
    const details = {
      decoratorId: 'memory.write-gate',
      callId: effect.toolCallId ?? operationId,
      error:
        error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
    };
    if (targetLogger?.error) {
      targetLogger.error('[Decorator] 记忆负反馈观测异常（已隔离）', details);
    } else {
      targetLogger?.warn('[Decorator] 记忆负反馈观测异常（已隔离）', details);
    }
  }
}

export function withMemory(options: MemoryWriteDecoratorOptions): Decorator<HandlerContext> {
  const { agentId, cognition, recalledByAgent, logger } = options;

  return (next) => ({
    infer: (operation, context) => next.infer(operation, context),
    async call(operation, context) {
      const effect = operation.input;
      if (effect.type !== 'CALL') return next.call(operation, context);
      const gated = await gateRememberCall(effect, agentId, cognition);
      if (gated.outcome) return gated.outcome;

      const outcome = await next.call({ ...operation, input: gated.effect }, context);
      await observeMutationFeedback({
        effect,
        outcome,
        operationId: operation.id,
        agentId,
        cognition,
        recalledByAgent,
        logger,
      });
      return outcome;
    },
  });
}
