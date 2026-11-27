/** 人工交互（ask）与任务计划（plan）工具的提示词与 Schema。 */
import type { SchemaDescriptor } from '@archer/contracts';

/** 人工交互工具的自描述。 */
export const ASK_DESCRIPTION = 'Ask a human for input or approval. Execution waits for a persisted human response.';

/** ask 工具摘要，供宿主界面展示 */
export const ASK_SUMMARY = '向人类请求输入或确认，执行等待已提交的答复。';

export const ASK_INPUT_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    options: { type: 'array', items: { type: 'string' } },
  },
  required: ['reason'],
};

/** 计划是模型声明的完整快照，不代表外部执行结果。 */
export const TOOL_PLAN_DESCRIPTION = `Record or update a stage plan for complex work (skip for simple single-step requests).
Use the user's language for title, stages, and explanation.
- Create: action="create", turn-local planId, expectedRevision=null.
- Update: action="update", same planId, latest committed expectedRevision, sending full title and steps.
- Keep at most one stage in_progress; mark stages completed as goals are met.
- Only create a new plan after all stages of the current plan are completed; plans do not carry across turns.`;

/** 计划声明沿用普通工具协议，身份和版本进入结果事实。 */
export const TOOL_PLAN_SUMMARY = '为复杂任务记录计划、修订与阶段进度。';
export const TOOL_PLAN_INVALID =
  'Plan requires action create/update, planId, title, expectedRevision (null for create, positive integer for update), and 1–30 stages with at most one in_progress stage.';

export const TOOL_PLAN_SCHEMA: SchemaDescriptor = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['create', 'update'] },
    planId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' },
    title: { type: 'string', minLength: 1, maxLength: 120 },
    expectedRevision: { type: ['integer', 'null'], minimum: 1 },
    explanation: { type: 'string', maxLength: 2000 },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: 30,
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 500 },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
        },
        required: ['text', 'status'],
        additionalProperties: false,
      },
    },
  },
  required: ['action', 'planId', 'title', 'expectedRevision', 'steps'],
  additionalProperties: false,
};
