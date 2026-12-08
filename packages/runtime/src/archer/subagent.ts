/** 批量并发子 Agent 委托的模型入口；资源、权限、归属和恢复均由 Handler 绑定的程序能力执行。 */
import {
  OperationRejected,
  type OperationContext,
  type JsonValue,
  type Provider,
  type CampScopePolicy,
  type DelegateTaskRequest,
} from '@archer/contracts';
import { provider, tool } from '@archer/camp';

export interface SubagentProviderOptions {
  id?: string;
  scope?: CampScopePolicy;
  instructions?: string;
  description?: string;
}

export function createSubagentProvider(options: SubagentProviderOptions = {}): Provider {
  const buildTask = (task: string, instructions?: unknown): DelegateTaskRequest => ({
    input: task,
    ...(typeof instructions === 'string' && instructions.trim()
      ? { instructions }
      : options.instructions
        ? { instructions: options.instructions }
        : {}),
    ...(options.scope ? { scope: options.scope } : {}),
  });

  const parseTasks = (rawTasks: unknown, requireTitle: boolean): DelegateTaskRequest[] => {
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new OperationRejected('tasks must be a non-empty array.', 'INVALID_ARGUMENT');
    }
    return rawTasks.map((item, index) => {
      const candidate = item as { title?: unknown; task?: unknown; instructions?: unknown } | null;
      if (
        requireTitle &&
        (!candidate || typeof candidate.title !== 'string' || !candidate.title.trim())
      ) {
        throw new OperationRejected(
          `tasks[${index}].title must be a non-empty string.`,
          'INVALID_ARGUMENT',
        );
      }
      if (!candidate || typeof candidate.task !== 'string' || !candidate.task.trim()) {
        throw new OperationRejected(
          `tasks[${index}].task must be a non-empty string.`,
          'INVALID_ARGUMENT',
        );
      }
      return buildTask(candidate.task, candidate.instructions);
    });
  };

  const invoke = (input: JsonValue, context: OperationContext) => {
    const value = input as { tasks?: unknown } | null;
    const tasks = parseTasks(value?.tasks, true);
    if (!context.delegate) {
      throw new OperationRejected('Controlled delegation is unavailable.', 'PERMISSION_DENIED');
    }
    return context.delegate({ tasks });
  };

  // 恢复路径兼容：新日志使用带 title 的 tasks 数组；旧日志可能缺少 title 或记录单任务 { task, instructions? }。
  const recover = (input: JsonValue, context: OperationContext) => {
    const value = input as { tasks?: unknown; task?: unknown; instructions?: unknown } | null;
    if (value && Array.isArray(value.tasks)) {
      const tasks = parseTasks(value.tasks, false);
      if (!context.delegate) {
        throw new OperationRejected('Controlled delegation is unavailable.', 'PERMISSION_DENIED');
      }
      return context.delegate({ tasks });
    }
    if (value && typeof value.task === 'string' && value.task.trim()) {
      if (!context.delegate) {
        throw new OperationRejected('Controlled delegation is unavailable.', 'PERMISSION_DENIED');
      }
      return context.delegate({
        tasks: [buildTask(value.task, value.instructions)],
        legacySingle: true,
      });
    }
    throw new OperationRejected('tasks must be a non-empty array.', 'INVALID_ARGUMENT');
  };

  return provider(
    options.id ?? 'subagent',
    {
      delegate: tool({
        description:
          options.description ??
          'Delegate one or more independent subtasks to isolated sub-agents. All submitted tasks run concurrently and their results are collected together.\n\n' +
            'Submit all independent subtasks in a single call. If the user requests N independent sub-agents, include all N tasks in the same tasks array whenever resource constraints permit. Do not split independent subtasks into sequential delegate calls.',
        summary: '批量派发隔离的子 Agent 并发执行独立子任务并统一收集结果。',
        inputSchema: {
          type: 'object',
          properties: {
            tasks: {
              type: 'array',
              minItems: 1,
              description:
                'Non-empty list of independent subtasks to run concurrently in isolated sub-agents.',
              items: {
                type: 'object',
                properties: {
                  title: {
                    type: 'string',
                    description:
                      'Required short, accurate task title (4-15 chars) for UI display only; it never reaches the sub-agent.',
                  },
                  task: { type: 'string', description: 'Clear instructions for the sub-agent.' },
                  instructions: {
                    type: 'string',
                    description: 'Optional system persona override.',
                  },
                },
                required: ['title', 'task'],
                additionalProperties: false,
              },
            },
          },
          required: ['tasks'],
          additionalProperties: false,
        },
        execution: 'write',
        recovery: 'observe',
        invoke,
        recover,
      }),
    },
    {
      identity: {
        name: '子 Agent 委托',
        description: '通过受控 Agent 操作批量并发提交并收集任务结果。',
      },
    },
  );
}
