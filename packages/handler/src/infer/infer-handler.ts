/**
 * 推理执行主流程：
 * 1. 复核是否已有已提交但未收束的推理响应（崩溃恢复直接复用）；
 * 2. 预算准入检查（与摘要请求共用同一 Turn 账本）；
 * 3. 单次参考准备（INFERENCE_PREPARE）；
 * 4. 上下文治理与有界摘要（manageContext）；
 * 5. 物理窗口准入（assertWindow）并经宿主提交后调用底层模型。
 * 提交异常（ExecutionCommitError）直接穿透，绝不降级为 Provider 失败。
 */
import type { ContextPlan, InferEffect, InferResult } from '@archer/contracts';
import type { SessionEffectOutcome, SessionInferenceRequest } from '@archer/agent';
import { ExecutionCommitError, type HandlerContext } from '../types.js';
import { prepareInference } from './preparation.js';
import { assertWindow } from '../context/context-window.js';
import { manageContext } from '../context/context-manager.js';
import { usageAdmission } from './usage.js';
import { infer } from './model-call.js';
import { abortedOutcome, elapsedMs, toErrorData } from '../outcome.js';

function compactOnlyOutcome(
  plan: ContextPlan | undefined,
  startedAt: number,
  context: HandlerContext,
): SessionEffectOutcome {
  const compactStep = plan?.steps.find((step) => step.kind === 'compact');
  return {
    status: 'completed',
    result: {
      content: compactStep
        ? `已完成上下文整理（${compactStep.beforeTokens.toLocaleString('en-US')} → ${compactStep.afterTokens.toLocaleString('en-US')} tokens）。`
        : '当前没有足够的历史对话需要整理，或整理后未能缩减上下文体积。',
      stopReason: 'stop',
      ...(plan ? { contextPlan: plan } : {}),
    },
    durationMs: elapsedMs(startedAt, context),
  };
}

export async function executeInference(
  effect: InferEffect,
  context: HandlerContext,
): Promise<SessionEffectOutcome | null> {
  if (context.signal.aborted) return abortedOutcome(context);
  const startedAt = context.now();
  const usage = [...context.inferenceHistory];

  // 已提交模型结果但外层尚未收束时直接复用，不再次读取参考或调用模型。
  const existing = context.effectRequests.find(
    (request) => request.purpose === 'agent' && request.status === 'completed',
  );
  if (existing?.result) {
    return {
      status: 'completed',
      result: existing.result,
      durationMs: elapsedMs(startedAt, context),
    };
  }

  try {
    const admit = () => {
      const error = usageAdmission(usage, context.tokenBudget);
      if (error) throw Object.assign(new Error(error.message), error);
      if (context.signal.aborted) throw new Error('Inference was cancelled.');
    };

    const callModel = async (
      request: InferEffect,
      purpose: 'agent' | 'compaction',
      preparations?: InferResult['preparations'],
      plan?: ContextPlan,
    ): Promise<SessionInferenceRequest> => {
      admit();
      const window = assertWindow(request, context.inference);
      // 请求先经宿主提交再调用；摘要模型不推送流式临时文本以免干扰主回复。
      const record = await context.executeInference(request, purpose, async () => ({
        ...(await infer(
          request,
          purpose === 'compaction' ? { ...context, onInferenceProgress: undefined } : context,
        )),
        ...(preparations ? { preparations } : {}),
        ...(window ? { contextWindow: window } : {}),
        ...(plan ? { contextPlan: plan } : {}),
      }));
      usage.push(record);
      return record;
    };

    admit();
    // 参考每次 INFER 只准备一次；摘要请求不运行项目准备或普通上下文链。
    const preparation = await prepareInference(effect, context);
    if (!preparation || context.signal.aborted) return abortedOutcome(context);

    const managed = await manageContext(effect, context, preparation.references, (request) =>
      callModel(request, 'compaction'),
    );
    if (effect.config?.compactOnly) {
      return compactOnlyOutcome(managed.plan, startedAt, context);
    }

    const result = await callModel(
      managed.request,
      'agent',
      preparation.preparations,
      managed.plan,
    );
    return {
      status: 'completed',
      result: result.result!,
      durationMs: elapsedMs(startedAt, context),
    };
  } catch (error) {
    if (error instanceof ExecutionCommitError) throw error;
    if (context.signal.aborted) return abortedOutcome(context);
    return {
      status: 'failed',
      error: toErrorData(error),
      durationMs: elapsedMs(startedAt, context),
    };
  }
}
