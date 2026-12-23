/** Provider 声明与本地接口分离；只有能力引用及元数据可进入事实。 */
import { z } from 'zod';
import { JsonValueSchema } from './json-schema.js';
import type { JsonObject, JsonValue, Snapshot } from './json.js';
import type { FileAccess } from './workspace-files.js';
import type { InferEffect, InferResult } from './effect.js';
import type { InferConfig } from './message.js';
import type { InferenceChunk } from './progress.js';
import type { ReasoningLevel } from './reasoning.js';
import type { SchemaDescriptor } from './schema.js';
import type { SandboxCommand, SandboxExecuteRequest, SandboxExecuteResult } from './sandbox.js';

export interface Contract<I = unknown, M extends object = JsonObject> {
  readonly id: string;
  readonly metadata: z.ZodType<M>;
  readonly methods: readonly (keyof I & string)[];
  /** 显式声明的可选方法；缺失表示能力不支持，非函数仍拒绝。 */
  readonly optionalMethods?: readonly (keyof I & string)[];
}
export interface Contribution<I = unknown, M extends object = JsonObject> {
  readonly contract: Contract<I, M>;
  readonly metadata: M;
  readonly implementation: I;
}
export interface Provider {
  readonly id: string;
  readonly identity: JsonObject;
  readonly capabilities: Readonly<Record<string, Contribution<any, any>>>;
  open?(context: { signal: AbortSignal }): Promise<void>;
  close?(): Promise<void>;
}
/** 宿主显式提供创建定义，容器可重建实例；工厂不进入日志或模型上下文。 */
export interface ProviderDefinition {
  readonly id: string;
  readonly create: (context: {
    signal: AbortSignal;
    input?: JsonValue;
  }) => Provider | Promise<Provider>;
}
export interface ProviderRefreshOptions {
  /** 单次候选的宿主配置，与并发刷新隔离，不进入事实。 */
  readonly input?: JsonValue;
  /** 候选校验并打开后、发布前持久化配置；失败保留当前实例。 */
  readonly commit?: () => Promise<void>;
}
export const CapabilityRefSchema = z
  .object({
    providerId: z.string().min(1),
    capabilityId: z.string().min(1),
    contractId: z.string().min(1),
    revision: z.string().min(1),
  })
  .strict();
export type CapabilityRef = z.infer<typeof CapabilityRefSchema>;
export interface CapabilityDescriptor {
  readonly ref: CapabilityRef;
  readonly metadata: JsonObject;
}
/** 解析结果由同一个能力版本提供；实现只在进程内使用。 */
export interface ResolvedCapability<I, M extends object> {
  readonly ref: CapabilityRef;
  readonly metadata: M;
  readonly implementation: I;
}
export interface ProviderInfo {
  readonly id: string;
  readonly identity: JsonObject;
  readonly capabilities: readonly CapabilityDescriptor[];
}
/**
 * Camp 能力视图裁剪策略：按 Provider、能力键、只读工具与技能边界收紧可见与可解析能力。
 */
export const CampScopePolicySchema = z
  .object({
    allowProviders: z.array(z.string().min(1)).optional(),
    allowCapabilities: z.array(z.string().min(1)).optional(),
    denyCapabilities: z.array(z.string().min(1)).optional(),
    readOnlyTools: z.boolean().optional(),
    hideSkills: z.boolean().optional(),
  })
  .strict();
export type CampScopePolicy = z.infer<typeof CampScopePolicySchema>;

export interface Camp {
  readonly signal: AbortSignal;
  providers(): readonly ProviderInfo[];
  list<I, M extends object>(
    contract: Contract<I, M>,
  ): readonly (Omit<CapabilityDescriptor, 'metadata'> & { metadata: M })[];
  resolve<I, M extends object>(
    ref: CapabilityRef,
    contract: Contract<I, M>,
  ): ResolvedCapability<I, M>;
  /** 使用者必须在资源释放前结束借用；不改变资源所有权。 */
  acquire(): () => void;
  /** 重新创建并原子发布指定 Provider，失败不改变当前声明。 */
  refreshProvider(providerId: string, options?: ProviderRefreshOptions): Promise<void>;
  close(): Promise<void>;
}
/** 受控模型配置上下文：区分配置意图与实际解析模型，不含任何凭据或传输配置。 */
export interface OperationModelContext {
  /** Agent 默认配置与 Turn 覆盖配置合并后的有效推理配置意图 */
  readonly config: InferConfig;
  /** 最近一次已提交模型响应实际解析出的服务与模型 */
  readonly resolved?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoning?: ReasoningLevel;
  };
}

/** 当前 Turn 的只读预算上下文：仅表达限额、已确认用量与剩余量，不构成跨 Agent 预算分配。 */
export interface OperationBudgetContext {
  readonly tokenBudget?: number;
  readonly consumedTokens: number | null;
  readonly remainingTokens: number | null;
  readonly hasUnknownUsage: boolean;
}

export interface DelegateTaskRequest {
  readonly input: import('./agent-session.js').AgentInput;
  readonly instructions?: string;
  readonly scope?: CampScopePolicy;
}

export interface OperationContext {
  /** Handler 绑定调用身份的受控程序委托入口：批量提交、并发执行并统一收集结果，不能取得整个 AgentManager。 */
  readonly delegate?: (request: {
    readonly tasks: readonly DelegateTaskRequest[];
    /** 仅用于恢复旧日志中的单任务输入，复用原始 effectId 作为 requestId。 */
    readonly legacySingle?: boolean;
  }) => Promise<JsonValue>;
  readonly signal: AbortSignal;
  /** 当前调用的确定身份，只供能力读取本轮已提交历史与建立稳定委托关联，不进入模型消息。 */
  readonly call?: {
    readonly agentId: string;
    readonly turnId: string;
    readonly effectId: string;
    readonly target: CapabilityRef;
  };
  readonly history?: import('./history.js').HistoryReader;
  readonly files?: FileAccess;
  readonly workspace?: import('./agent-session.js').Workspace;
  /** 仅为声明了沙箱引用的 Shell 工具开放，工作区由 Handler 固定。 */
  readonly confine?: (command: SandboxCommand) => SandboxCommand;
  /** 仅为支持直接托管启动受限进程的沙箱后端开放，工作区由 Handler 固定。 */
  readonly sandboxExecute?: (request: SandboxExecuteRequest) => Promise<SandboxExecuteResult>;
  readonly inference?: Snapshot<Pick<InferEffect, 'messages' | 'config'>>;
  readonly model?: OperationModelContext;
  readonly budget?: OperationBudgetContext;
}
export interface Tool {
  /** 只依据权威事实重新观察原操作；不得盲目重复外部副作用。 */
  recover?(input: JsonValue, context: OperationContext): JsonValue | Promise<JsonValue>;
  invoke(input: JsonValue, context: OperationContext): JsonValue | Promise<JsonValue>;
}
export interface Skill {
  load(context: OperationContext): SkillContent | Promise<SkillContent>;
}
export interface InferencePrepare {
  prepare(input: JsonValue, context: OperationContext): JsonValue | Promise<JsonValue>;
}
export const SkillContentSchema = z
  .object({ content: z.string(), revision: z.string().optional() })
  .strict();
export type SkillContent = z.infer<typeof SkillContentSchema>;
export const SKILL_CONTENT_MAX_BYTES = 65_536;
export interface ToolMetadata {
  description: string;
  inputSchema: SchemaDescriptor;
  execution: 'read' | 'write' | 'shell';
  /** 宿主装配时固定 Shell 所用沙箱的来源与版本。 */
  sandbox?: CapabilityRef;
  /** 宿主界面用的简短说明，不进入模型声明；缺失时界面退回契约用途。 */
  summary?: string;
  interaction?: 'human';
  /** 依赖前序调用提交结果的只读工具须单独执行，仍使用只读权限与失败语义。 */
  serial?: true;
  resultView?: 'output';
  recovery?: 'observe';
}
export interface SkillMetadata {
  name: string;
  description: string;
  /** 宿主界面用的来源标识与技能目录；不进入模型声明。 */
  source?: string;
  path?: string;
  /** 技能包内 references/scripts/assets 的文件清单；正文始终由 load 返回。 */
  resources?: readonly SkillResource[];
  resourcesTruncated?: boolean;
}
export const SkillResourceSchema = z
  .object({ path: z.string().min(1), size: z.number().int().nonnegative() })
  .strict();
export type SkillResource = z.infer<typeof SkillResourceSchema>;
export interface PrepareMetadata {
  description: string;
  input: JsonValue;
  order?: number;
}
/** 完整模型输入的估算；估算值不是服务端精确计数。 */
export interface InferenceMeasurement {
  contextWindow: number;
  maxOutputTokens: number;
  estimatedInputTokens: number;
  method: string;
  /** 本次测算实际解析出的服务与模型（无凭据） */
  provider?: string;
  model?: string;
  /** 模型实际支持的最低思考等级，供摘要等低推理任务选用。 */
  lowestReasoning?: ReasoningLevel;
}
export interface Inference {
  /** 同步计量且不执行外部请求；相同模型和请求返回相同口径，追加完整消息不减少估算输入，供安全边界二分使用。 */
  measure?(effect: InferEffect): InferenceMeasurement | undefined;
  infer(
    effect: InferEffect,
    signal: AbortSignal,
    onProgress?: (chunk: InferenceChunk) => void,
    /** 会话级传输标识。只用于 OpenCode 路由头，不进入事实。 */
    sessionId?: string,
  ): Promise<InferResult>;
}
export const PreparationSchema = z.object({
  ref: CapabilityRefSchema,
  input: JsonValueSchema,
  order: z.number().optional(),
});
export type Preparation = z.infer<typeof PreparationSchema>;
