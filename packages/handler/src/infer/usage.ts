/** 预算从已提交真实请求派生；缓存属于输入子集，缺失或未知不能记零。 */
import type { ErrorData, OperationBudgetContext } from '@archer/contracts';
import type { SessionInferenceRequest } from '@archer/agent';

/** 汇总当前 Turn 已确认推理用量与剩余预算；存在未确认或缺失用量时如实标记未知。 */
export function summarizeTurnUsage(
  requests: readonly SessionInferenceRequest[],
  tokenBudget?: number,
): OperationBudgetContext {
  let consumed = 0;
  for (const request of requests) {
    if (request.status !== 'completed' || !request.result?.usage) {
      return {
        ...(tokenBudget === undefined ? {} : { tokenBudget }),
        consumedTokens: null,
        remainingTokens: null,
        hasUnknownUsage: true,
      };
    }
    consumed += request.result.usage.promptTokens + request.result.usage.completionTokens;
  }
  return {
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    consumedTokens: consumed,
    remainingTokens: tokenBudget === undefined ? null : Math.max(0, tokenBudget - consumed),
    hasUnknownUsage: false,
  };
}

export function usageAdmission(
  requests: readonly SessionInferenceRequest[],
  tokenBudget?: number,
): ErrorData | null {
  if (tokenBudget === undefined) return null;
  const summary = summarizeTurnUsage(requests, tokenBudget);
  if (summary.hasUnknownUsage || summary.consumedTokens === null) {
    return {
      code: 'TOKEN_USAGE_UNAVAILABLE',
      message: '推理用量缺失或尚未确认，无法核实本 Turn 的预算，已停止后续推理。',
    };
  }
  return summary.consumedTokens >= tokenBudget
    ? {
        code: 'TOKEN_BUDGET_EXCEEDED',
        message: `本 Turn 已使用 ${summary.consumedTokens} tokens，达到预算 ${tokenBudget}，已停止后续推理。`,
      }
    : null;
}
