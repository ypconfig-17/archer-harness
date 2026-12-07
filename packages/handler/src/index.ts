/**
 * @archer/handler — 线性 Effect 执行器、统一 I/O 装饰器与上下文治理
 *
 * 按职责分为四大块：
 * - 核心调度与原语：types / execute / outcome
 * - 能力调用域：call/（授权、人工交互识别、CALL 与 CALL_BATCH 扇出）
 * - 模型推理域：infer/（预算准入、参考准备、模型调用与推理主流程）
 * - 上下文治理域：context/（视图构建、策略引擎、窗口测量、摘要规划、认知门控与工具节选）
 */

export * from './types.js';
export * from './execute.js';
export * from './replay.js';
export * from './outcome.js';
export * from './ports/session-store.js';
export * from './decorators/admission.js';
export * from './decorators/audit.js';
export * from './decorators/authorization.js';
export * from './decorators/durability.js';
export * from './decorators/human-interaction.js';
export * from './decorators/memory-gate.js';
export * from './decorators/model-accounting.js';
export * from './decorators/progress.js';
export * from './decorators/resource.js';

export * from './call/call-handler.js';
export * from './call/authorization.js';
export * from './call/command-approval.js';
export * from './call/human-interaction.js';
export * from './call/targets.js';

export * from './infer/infer-handler.js';
export * from './infer/model-call.js';
export * from './infer/preparation.js';
export * from './infer/usage.js';

export * from './context/context-manager.js';
export * from './context/context-builder.js';
export * from './context/context-policy.js';
export * from './context/context-window.js';
export * from './context/compaction.js';
export * from './context/compaction-gate.js';
export * from './context/tool-result-window.js';
export * from './context/execution-reference.js';
export * from './context/handoff-report.js';
export * from './context/history.js';
