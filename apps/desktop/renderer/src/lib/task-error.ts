/** 上游返回明确的账号或区域限制时转成可操作提示；未知错误保留原文，不按状态码猜测原因。 */
const OPENCODE_REGION =
  /This OpenCode Go model is hosted outside Europe and the United States\. Select Global at (\S+) to use it\./i;

export function taskErrorMessage(message: string): string {
  // 余额不足可能是纯文本或 402 包裹的 JSON；只识别明确字段，不把普通 402 当成余额问题。
  const payload = message.replace(/^\s*402\s*:\s*/, '').trim();
  let insufficientBalance = /^insufficient balance(?:\s*\(request_id:[^)]*\))?$/i.test(payload);
  try {
    const parsed: unknown = JSON.parse(payload);
    if (parsed && typeof parsed === 'object') {
      const envelope = parsed as Record<string, unknown>;
      const error =
        envelope.error && typeof envelope.error === 'object'
          ? (envelope.error as Record<string, unknown>)
          : envelope;
      insufficientBalance =
        error.type === 'insufficient_balance_error' ||
        error.code === 'insufficient_balance_error' ||
        (typeof error.message === 'string' &&
          /^insufficient balance(?:\s*\(request_id:[^)]*\))?$/i.test(error.message.trim()));
    }
  } catch {
    // 上游也可能返回普通文本，解析失败时沿用明确文本匹配结果。
  }
  if (insufficientBalance) return '模型服务余额不足，请充值或切换模型后重试。';

  // OpenCode 的区域设置限制模型可用范围，上游消息自带控制台链接，直接用于操作。
  const region = OPENCODE_REGION.exec(message);
  if (region)
    return `OpenCode 账号区域未选择 Global，当前模型被上游拒绝。请在 ${region[1]} 选择 Global 后重试。`;
  return message;
}
