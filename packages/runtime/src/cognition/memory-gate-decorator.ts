/**
 * Archer Runtime — 记忆召回与终态反馈协调器
 *
 * - 写入门控与修改负反馈装饰器实现统一收口在 @archer/handler/src/decorators/memory-gate.ts；
 * - 本协调器仅负责宿主侧 Camp 桥接：在 INFERENCE_PREPARE 命中记忆时通过无 call 上下文
 *   读取内部 trace.cognitionToken（绝不注入模型上下文），并在 Turn 无错完成时上报正反馈 (actual: 1)。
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
import {
  createMemoryWriteDecorator,
  type CognitionGatePort,
  type DecoratorLogger,
  type HandlerDecorator,
} from '@archer/handler';

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function logWarning(
  logger: DecoratorLogger,
  message: string,
  details: Record<string, unknown>,
): void {
  if (logger.error) {
    logger.error(message, details);
  } else {
    logger.warn(message, details);
  }
}

export interface MemoryCognitionTrackerOptions {
  readonly cognition: CognitionGatePort;
  readonly logger?: DecoratorLogger;
}

export class MemoryCognitionTracker {
  private readonly cognition: CognitionGatePort;
  private readonly logger: DecoratorLogger;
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

  /** 委托 @archer/handler 生成统一的 memory.write-gate 装饰器。 */
  createDecorator(): HandlerDecorator {
    return createMemoryWriteDecorator({
      cognition: this.cognition,
      recalledByAgent: this.recalledByAgent,
      logger: this.logger,
    });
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
      .find((item) => item.ref.providerId === providerId && item.ref.capabilityId === 'get');
    if (!getTool) return;

    const release = camp.acquire();
    try {
      const { implementation } = camp.resolve(getTool.ref, TOOL);
      let agentMap = this.recalledByAgent.get(agentId);

      for (const id of matchIds) {
        if (signal.aborted) break;
        const trace = await this.readTraceInternal(implementation, id, workspace, signal, agentId);
        const token = trace?.cognitionToken;
        if (typeof token !== 'string' || token.length === 0) continue;

        if (!agentMap) {
          agentMap = new Map();
          this.recalledByAgent.set(agentId, agentMap);
        }
        agentMap.set(id, token);
      }
    } finally {
      release();
    }
  }

  private async readTraceInternal(
    implementation: {
      invoke(
        input: JsonValue,
        context: { signal: AbortSignal; workspace?: Workspace },
      ): JsonValue | Promise<JsonValue>;
    },
    id: string,
    workspace: Workspace | undefined,
    signal: AbortSignal,
    agentId: string,
  ): Promise<MemoryReadResult['trace']> {
    const primaryScope: JsonObject = workspace ? { id, scope: 'project' } : { id, scope: 'personal' };
    try {
      let result = (await implementation.invoke(primaryScope, {
        signal,
        ...(workspace ? { workspace } : {}),
      })) as unknown as MemoryReadResult;
      if (!result?.trace && workspace) {
        result = (await implementation.invoke(
          { id, scope: 'personal' },
          { signal, workspace },
        )) as unknown as MemoryReadResult;
      }
      return result?.trace ?? null;
    } catch (error) {
      logWarning(this.logger, '[MemoryCognition] 读取召回记忆内部 token 失败（已忽略）', {
        agentId,
        memoryId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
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
        logWarning(this.logger, '[MemoryCognition] 记忆召回正反馈失败（已隔离）', {
          agentId,
          memoryId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
