import type { LexiconEntry } from '../types.js';

/**
 * 默认中英通用语义词典（纯通用语义通道，零业务概念耦合）。
 * 每个词条映射到 256 个直连槽位之一，并标注 12 个通用认知通道与极性。
 */
export const DEFAULT_ZH_EN_LEXICON: LexiconEntry[] = [
  // confirmation
  { token: '对', slot: 0, channel: 'confirmation', polarity: 1 },
  { token: '是的', slot: 1, channel: 'confirmation', polarity: 1 },
  { token: '没错', slot: 2, channel: 'confirmation', polarity: 1 },
  { token: '继续', slot: 3, channel: 'confirmation', polarity: 1 },
  { token: 'yes', slot: 4, channel: 'confirmation', polarity: 1 },
  { token: 'correct', slot: 5, channel: 'confirmation', polarity: 1 },
  { token: 'proceed', slot: 6, channel: 'confirmation', polarity: 1 },
  { token: 'ok', slot: 7, channel: 'confirmation', polarity: 1 },

  // rejection
  { token: '不对', slot: 10, channel: 'rejection', polarity: 1 },
  { token: '错了', slot: 11, channel: 'rejection', polarity: 1 },
  { token: '别', slot: 12, channel: 'rejection', polarity: 1 },
  { token: '停止', slot: 13, channel: 'rejection', polarity: 1 },
  { token: 'no', slot: 14, channel: 'rejection', polarity: 1 },
  { token: 'wrong', slot: 15, channel: 'rejection', polarity: 1 },
  { token: 'stop', slot: 16, channel: 'rejection', polarity: 1 },
  { token: 'cancel', slot: 17, channel: 'rejection', polarity: 1 },

  // correction
  { token: '应该', slot: 20, channel: 'correction', polarity: 1 },
  { token: '改成', slot: 21, channel: 'correction', polarity: 1 },
  { token: '而不是', slot: 22, channel: 'correction', polarity: 1 },
  { token: '其实', slot: 23, channel: 'correction', polarity: 1 },
  { token: 'instead', slot: 24, channel: 'correction', polarity: 1 },
  { token: 'actually', slot: 25, channel: 'correction', polarity: 1 },
  { token: 'fix', slot: 26, channel: 'correction', polarity: 1 },
  { token: 'change', slot: 27, channel: 'correction', polarity: 1 },

  // instruction
  { token: '请', slot: 30, channel: 'instruction', polarity: 1 },
  { token: '帮我', slot: 31, channel: 'instruction', polarity: 1 },
  { token: '执行', slot: 32, channel: 'instruction', polarity: 1 },
  { token: '生成', slot: 33, channel: 'instruction', polarity: 1 },
  { token: 'please', slot: 34, channel: 'instruction', polarity: 1 },
  { token: 'run', slot: 35, channel: 'instruction', polarity: 1 },
  { token: 'create', slot: 36, channel: 'instruction', polarity: 1 },
  { token: 'implement', slot: 37, channel: 'instruction', polarity: 1 },

  // constraint
  { token: '必须', slot: 40, channel: 'constraint', polarity: 1 },
  { token: '禁止', slot: 41, channel: 'constraint', polarity: 1 },
  { token: '严禁', slot: 42, channel: 'constraint', polarity: 1 },
  { token: '只能', slot: 43, channel: 'constraint', polarity: 1 },
  { token: 'must', slot: 44, channel: 'constraint', polarity: 1 },
  { token: 'never', slot: 45, channel: 'constraint', polarity: 1 },
  { token: 'only', slot: 46, channel: 'constraint', polarity: 1 },
  { token: 'strictly', slot: 47, channel: 'constraint', polarity: 1 },

  // preference
  { token: '偏好', slot: 50, channel: 'preference', polarity: 1 },
  { token: '习惯', slot: 51, channel: 'preference', polarity: 1 },
  { token: '喜欢', slot: 52, channel: 'preference', polarity: 1 },
  { token: '默认', slot: 53, channel: 'preference', polarity: 1 },
  { token: 'prefer', slot: 54, channel: 'preference', polarity: 1 },
  { token: 'always', slot: 55, channel: 'preference', polarity: 1 },
  { token: 'style', slot: 56, channel: 'preference', polarity: 1 },
  { token: 'convention', slot: 57, channel: 'preference', polarity: 1 },

  // retention
  { token: '记住', slot: 60, channel: 'retention', polarity: 1 },
  { token: '保存', slot: 61, channel: 'retention', polarity: 1 },
  { token: '记录', slot: 62, channel: 'retention', polarity: 1 },
  { token: '以后', slot: 63, channel: 'retention', polarity: 1 },
  { token: 'remember', slot: 64, channel: 'retention', polarity: 1 },
  { token: 'save', slot: 65, channel: 'retention', polarity: 1 },
  { token: 'keep', slot: 66, channel: 'retention', polarity: 1 },
  { token: 'note', slot: 67, channel: 'retention', polarity: 1 },

  // forgetting
  { token: '忘掉', slot: 70, channel: 'forgetting', polarity: 1 },
  { token: '忽略', slot: 71, channel: 'forgetting', polarity: 1 },
  { token: '删掉', slot: 72, channel: 'forgetting', polarity: 1 },
  { token: '作废', slot: 73, channel: 'forgetting', polarity: 1 },
  { token: 'forget', slot: 74, channel: 'forgetting', polarity: 1 },
  { token: 'ignore', slot: 75, channel: 'forgetting', polarity: 1 },
  { token: 'discard', slot: 76, channel: 'forgetting', polarity: 1 },
  { token: 'drop', slot: 77, channel: 'forgetting', polarity: 1 },

  // recall
  { token: '之前', slot: 80, channel: 'recall', polarity: 1 },
  { token: '上次', slot: 81, channel: 'recall', polarity: 1 },
  { token: '刚才', slot: 82, channel: 'recall', polarity: 1 },
  { token: '历史', slot: 83, channel: 'recall', polarity: 1 },
  { token: 'previous', slot: 84, channel: 'recall', polarity: 1 },
  { token: 'earlier', slot: 85, channel: 'recall', polarity: 1 },
  { token: 'history', slot: 86, channel: 'recall', polarity: 1 },
  { token: 'recall', slot: 87, channel: 'recall', polarity: 1 },

  // uncertainty
  { token: '不确定', slot: 90, channel: 'uncertainty', polarity: 1 },
  { token: '可能', slot: 91, channel: 'uncertainty', polarity: 1 },
  { token: '也许', slot: 92, channel: 'uncertainty', polarity: 1 },
  { token: '试试', slot: 93, channel: 'uncertainty', polarity: 1 },
  { token: 'maybe', slot: 94, channel: 'uncertainty', polarity: 1 },
  { token: 'unsure', slot: 95, channel: 'uncertainty', polarity: 1 },
  { token: 'perhaps', slot: 96, channel: 'uncertainty', polarity: 1 },
  { token: 'guess', slot: 97, channel: 'uncertainty', polarity: 1 },

  // tool_hard_error
  { token: 'enoent', slot: 100, channel: 'tool_hard_error', polarity: 1 },
  { token: 'eacces', slot: 101, channel: 'tool_hard_error', polarity: 1 },
  { token: 'eperm', slot: 102, channel: 'tool_hard_error', polarity: 1 },
  { token: 'exception', slot: 103, channel: 'tool_hard_error', polarity: 1 },
  { token: 'fatal', slot: 104, channel: 'tool_hard_error', polarity: 1 },
  { token: 'crash', slot: 105, channel: 'tool_hard_error', polarity: 1 },
  { token: 'failed', slot: 106, channel: 'tool_hard_error', polarity: 1 },
  { token: '失败', slot: 107, channel: 'tool_hard_error', polarity: 1 },
  { token: '报错', slot: 108, channel: 'tool_hard_error', polarity: 1 },

  // tool_soft_warn
  { token: 'deprecated', slot: 110, channel: 'tool_soft_warn', polarity: 1 },
  { token: 'warning', slot: 111, channel: 'tool_soft_warn', polarity: 1 },
  { token: 'retry', slot: 112, channel: 'tool_soft_warn', polarity: 1 },
  { token: 'timeout', slot: 113, channel: 'tool_soft_warn', polarity: 1 },
  { token: 'slow', slot: 114, channel: 'tool_soft_warn', polarity: 1 },
  { token: '警告', slot: 115, channel: 'tool_soft_warn', polarity: 1 },
  { token: '超时', slot: 116, channel: 'tool_soft_warn', polarity: 1 },
  { token: '重试', slot: 117, channel: 'tool_soft_warn', polarity: 1 },
];
