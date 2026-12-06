/** 认知门控纯端口与 context.compact 特征提取、best-effort 2 步结算。 */
import type {
  CognitionTextInput,
  ContextMetrics,
  InferEffect,
  Message,
} from '@archer/contracts';
import type { HandlerContext } from '../types.js';

export type CognitionDecisionSource = 'fallback' | 'shadow' | 'neural';

export interface CognitionGateDecideInput {
  readonly gateId: string;
  readonly sessionId: string;
  readonly features: Record<string, number>;
  readonly text?: CognitionTextInput;
  readonly fallbackAllow: boolean;
}

export interface CognitionGateDecision {
  readonly allow: boolean;
  readonly score?: number;
  readonly source: CognitionDecisionSource;
  readonly sampleToken: string | null;
}

export interface CognitionGateFeedbackInput {
  readonly gateId: string;
  readonly sampleToken: string | null;
  readonly actual: 0 | 1;
}

export interface CognitionGateFeedbackReceipt {
  readonly applied: boolean;
  readonly reason?: string;
  readonly modelVersion?: number;
}

/** Handler 消费的认知门控只读端口；由宿主注入，不直接依赖 @archer/camp 或 @archer/cognition。 */
export interface CognitionGatePort {
  decide(input: CognitionGateDecideInput): Promise<CognitionGateDecision>;
  feedback(input: CognitionGateFeedbackInput): Promise<CognitionGateFeedbackReceipt>;
}

interface PendingCompactionCheck {
  readonly sampleToken: string;
  readonly compactedAtAssistantCount: number;
  readonly droppedFilePaths: ReadonlySet<string>;
}

interface CognitionTransientState {
  readonly pendingCompactions: Map<string, PendingCompactionCheck>;
  readonly lastMeasuredTokens: Map<string, number>;
}

/**
 * 进程内 best-effort 观测状态绑定到宿主注入的 CognitionGatePort 实例；
 * 宿主销毁后随 GC 自动释放，避免多 Archer 实例间串扰或内存泄漏。
 */
const transientStates = new WeakMap<CognitionGatePort, CognitionTransientState>();

function stateFor(cognition: CognitionGatePort): CognitionTransientState {
  let state = transientStates.get(cognition);
  if (!state) {
    state = {
      pendingCompactions: new Map(),
      lastMeasuredTokens: new Map(),
    };
    transientStates.set(cognition, state);
  }
  return state;
}

const WRITE_TOOL_HINTS = ['write', 'edit', 'delete', 'remove', 'patch', 'shell', 'exec', 'bash'];
const READ_TOOL_HINTS = ['read', 'view', 'cat', 'open', 'inspect'];

function countAssistantMessages(messages: readonly Message[]): number {
  let count = 0;
  for (const message of messages) {
    if (message.role === 'assistant') count += 1;
  }
  return count;
}

/** 统计历史尾部连续的工具失败次数，用于识别当前是否处于报错重试循环。 */
function countTailConsecutiveFailures(messages: readonly Message[]): {
  consecutiveFailures: number;
  lastErrorText?: string;
  lastErrorToolName?: string;
} {
  let consecutiveFailures = 0;
  let lastErrorText: string | undefined;
  let lastErrorToolName: string | undefined;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'tool') {
      if (message.isError) {
        consecutiveFailures += 1;
        if (lastErrorText === undefined && typeof message.content === 'string') {
          lastErrorText = message.content.slice(0, 512);
          lastErrorToolName = message.toolName;
        }
        continue;
      }
      break;
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      continue;
    }
    break;
  }

  return { consecutiveFailures, lastErrorText, lastErrorToolName };
}

/** 判断最近一次助手交互是否处于写入/执行阶段。 */
function detectWritePhase(messages: readonly Message[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'assistant') {
      const calls = message.toolCalls ?? [];
      return calls.some((call) => {
        const lower = call.name.toLowerCase();
        return WRITE_TOOL_HINTS.some((hint) => lower.includes(hint));
      });
    }
    if (message.role === 'user') return false;
  }
  return false;
}

/** 从工具调用参数中提取文件路径（用于追踪被压缩掉的文件是否在短期内被重读）。 */
function extractToolFilePaths(messages: readonly Message[], onlyReads = false): Set<string> {
  const paths = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    for (const call of message.toolCalls) {
      if (onlyReads) {
        const lower = call.name.toLowerCase();
        if (!READ_TOOL_HINTS.some((hint) => lower.includes(hint))) continue;
      }
      const args = call.input;
      if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
      const record = args as Record<string, unknown>;
      for (const key of ['path', 'filePath', 'file', 'targetPath']) {
        const candidate = record[key];
        if (typeof candidate === 'string' && candidate.trim()) {
          paths.add(candidate.trim());
        }
      }
    }
  }
  return paths;
}

/** 检查自压缩时刻之后新增的助手交互中，是否立刻重读了被摘要覆盖的文件。 */
function hasRereadDroppedFiles(
  history: readonly Message[],
  pending: PendingCompactionCheck,
): boolean {
  if (pending.droppedFilePaths.size === 0) return false;
  let seenAssistants = 0;
  const recentMessages: Message[] = [];
  for (const message of history) {
    if (message.role !== 'assistant') continue;
    seenAssistants += 1;
    if (seenAssistants > pending.compactedAtAssistantCount) {
      recentMessages.push(message);
    }
  }
  const rereadPaths = extractToolFilePaths(recentMessages, true);
  for (const path of rereadPaths) {
    if (pending.droppedFilePaths.has(path)) return true;
  }
  return false;
}

/**
 * 在推理前检查上一次压缩的 2 步观测窗口是否已满足结算条件。
 * 若 1~2 步内立刻重读被压缩文件或连续失败 >= 2，则上报负反馈；稳定度过 2 步上报正反馈。
 */
export async function settleCompactionFeedback(
  effect: InferEffect,
  context: HandlerContext,
): Promise<void> {
  if (!context.cognition || effect.config?.compactOnly) return;
  const { pendingCompactions } = stateFor(context.cognition);
  const pending = pendingCompactions.get(context.agentId);
  if (!pending) return;

  const history = effect.messages.slice(effect.promptPrefixCount);
  const stepsSinceCompaction = countAssistantMessages(history) - pending.compactedAtAssistantCount;
  if (stepsSinceCompaction <= 0) return;

  const { consecutiveFailures } = countTailConsecutiveFailures(history);
  const hasReread = hasRereadDroppedFiles(history, pending);

  let actual: 0 | 1 | null = null;
  if (hasReread || consecutiveFailures >= 2) {
    actual = 0;
  } else if (stepsSinceCompaction >= 2) {
    actual = 1;
  }
  if (actual === null) return;

  pendingCompactions.delete(context.agentId);
  try {
    await context.cognition.feedback({
      gateId: 'context.compact',
      sampleToken: pending.sampleToken,
      actual,
    });
  } catch (error) {
    context.logger?.warn('[Cognition] context.compact 反馈观测异常（已隔离）', {
      agentId: context.agentId,
      actual,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 咨询认知门控是否执行 context.compact。
 * 特征口径与 measureWindow() 保持一致；当已超过物理输入上限时强制保底压缩，避免窗口溢出。
 */
export async function evaluateCompactionGate(params: {
  effect: InferEffect;
  context: HandlerContext;
  metrics: ContextMetrics;
  fallbackAllow: boolean;
}): Promise<CognitionGateDecision> {
  const { effect, context, metrics, fallbackAllow } = params;
  if (!context.cognition) {
    return { allow: fallbackAllow, source: 'fallback', sampleToken: null };
  }

  const history = effect.messages.slice(effect.promptPrefixCount);
  const contextRatio =
    metrics.inputLimit > 0 ? metrics.estimatedInputTokens / metrics.inputLimit : 0;
  const { lastMeasuredTokens } = stateFor(context.cognition);
  const previousTokens = lastMeasuredTokens.get(context.agentId) ?? 0;
  const deltaTokens = Math.max(0, metrics.estimatedInputTokens - previousTokens);
  lastMeasuredTokens.set(context.agentId, metrics.estimatedInputTokens);

  const { consecutiveFailures, lastErrorText, lastErrorToolName } =
    countTailConsecutiveFailures(history);
  const isWritePhase = detectWritePhase(history) ? 1 : 0;
  const stepProgress = Math.min(1, metrics.historyMessages / 40);

  const text: CognitionTextInput | undefined = lastErrorText
    ? {
        toolErrorText: lastErrorText,
        ...(lastErrorToolName ? { toolName: lastErrorToolName } : {}),
      }
    : undefined;

  try {
    return await context.cognition.decide({
      gateId: 'context.compact',
      sessionId: context.agentId,
      features: {
        contextRatio,
        deltaTokensLog: Math.log1p(deltaTokens),
        consecutiveFailures,
        isWritePhase,
        stepProgress,
      },
      ...(text ? { text } : {}),
      fallbackAllow,
    });
  } catch {
    return { allow: fallbackAllow, source: 'fallback', sampleToken: null };
  }
}

/** 在摘要被采纳后记录待结算的 2 步观测状态。 */
export function recordPendingCompaction(params: {
  cognition?: CognitionGatePort;
  agentId: string;
  sampleToken: string | null;
  effect: InferEffect;
  previousCoveredCount: number;
  nextCoveredCount: number;
}): void {
  const { cognition, agentId, sampleToken, effect, previousCoveredCount, nextCoveredCount } = params;
  if (!cognition || !sampleToken) return;
  const history = effect.messages.slice(effect.promptPrefixCount);
  const droppedSlice = history.slice(previousCoveredCount, nextCoveredCount);
  const droppedFilePaths = extractToolFilePaths(droppedSlice, false);
  stateFor(cognition).pendingCompactions.set(agentId, {
    sampleToken,
    compactedAtAssistantCount: countAssistantMessages(history),
    droppedFilePaths,
  });
}
