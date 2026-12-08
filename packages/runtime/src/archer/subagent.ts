/** 同步委托的模型入口；资源、权限、归属和恢复均由 Handler 绑定的程序能力执行。 */
import {
  OperationRejected,
  type OperationContext,
  type JsonValue,
  type Provider,
  type CampScopePolicy,
} from '@archer/contracts';
import { provider, tool } from '@archer/camp';

export interface SubagentProviderOptions {
  id?: string;
  scope?: CampScopePolicy;
  instructions?: string;
  description?: string;
}

export function createSubagentProvider(options: SubagentProviderOptions = {}): Provider {
  const invoke = (input: JsonValue, context: OperationContext) => {
    const value = input as { task?: unknown; instructions?: unknown } | null;
    if (!value || typeof value.task !== 'string' || !value.task.trim()) {
      throw new OperationRejected('Subagent task must be a non-empty string.', 'INVALID_ARGUMENT');
    }
    if (!context.delegate)
      throw new OperationRejected('Controlled delegation is unavailable.', 'PERMISSION_DENIED');
    return context.delegate({
      input: value.task,
      ...(typeof value.instructions === 'string'
        ? { instructions: value.instructions }
        : options.instructions
          ? { instructions: options.instructions }
          : {}),
      ...(options.scope ? { scope: options.scope } : {}),
    });
  };
  return provider(
    options.id ?? 'subagent',
    {
      delegate: tool({
        description:
          options.description ??
          'Delegate a focused subtask to an isolated sub-agent with restricted capabilities and return its final answer.',
        summary: '派发隔离的子 Agent 执行聚焦子任务。',
        inputSchema: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Clear instructions for the sub-agent.' },
            instructions: { type: 'string', description: 'Optional system persona override.' },
          },
          required: ['task'],
          additionalProperties: false,
        },
        execution: 'write',
        recovery: 'observe',
        invoke,
        recover: invoke,
      }),
    },
    { identity: { name: '子 Agent 委托', description: '通过受控 Agent 操作提交并观察任务。' } },
  );
}
