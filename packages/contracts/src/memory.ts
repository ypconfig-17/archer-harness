/** 记忆领域协议：定义 MemoryTrace 与 remember / recall / revise / forget 契约。 */
import { z } from 'zod';

export const MemoryScopeSchema = z.enum(['personal', 'project']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryKindSchema = z.enum(['episodic', 'semantic', 'procedural']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryValiditySchema = z.enum(['valid', 'invalidated']);
export type MemoryValidity = z.infer<typeof MemoryValiditySchema>;

export const MemoryRetentionSchema = z.enum(['active', 'faded']);
export type MemoryRetention = z.infer<typeof MemoryRetentionSchema>;

export const MemoryForgetModeSchema = z.enum(['invalidate', 'fade']);
export type MemoryForgetMode = z.infer<typeof MemoryForgetModeSchema>;

export const MemoryIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
export const MemoryKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
export const MemoryOperationIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);

export const ExperienceRefSchema = z.strictObject({
  type: z.enum(['user', 'agent', 'system', 'import']),
  label: z.string().min(1).max(256).optional(),
  agentId: z.string().min(1).max(128).optional(),
  turnId: z.string().min(1).max(128).optional(),
  seq: z.number().int().min(1).optional(),
});
export type ExperienceRef = z.infer<typeof ExperienceRefSchema>;

export interface RecallStatistics {
  count: number;
  lastRecalledAt?: number;
}

export const MemoryRememberSchema = z.strictObject({
  id: MemoryIdSchema,
  operationId: MemoryOperationIdSchema.optional(),
  kind: MemoryKindSchema.default('semantic'),
  key: MemoryKeySchema.optional(),
  content: z.string().min(1).max(8192),
  tags: z.array(z.string().min(1).max(64)).max(16).default([]),
  origins: z.array(ExperienceRefSchema).max(16).default([]),
  context: z.string().min(1).max(512).optional(),
  pinned: z.boolean().default(false),
  /** 仅用于控制平面延迟训练的内部透传令牌，严禁暴露给模型工具 Schema 或上下文。 */
  cognitionToken: z.string().min(1).max(16_384).nullable().optional(),
});
export type MemoryRemember = z.infer<typeof MemoryRememberSchema>;
export type MemoryRememberInput = z.input<typeof MemoryRememberSchema>;

export const MemoryReviseSchema = z
  .strictObject({
    operationId: MemoryOperationIdSchema,
    id: MemoryIdSchema,
    expectedVersion: z.number().int().min(1),
    kind: MemoryKindSchema.optional(),
    key: MemoryKeySchema.nullable().optional(),
    content: z.string().min(1).max(8192).optional(),
    tags: z.array(z.string().min(1).max(64)).max(16).optional(),
    origins: z.array(ExperienceRefSchema).max(16).optional(),
    context: z.string().min(1).max(512).nullable().optional(),
    pinned: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.kind !== undefined ||
      value.key !== undefined ||
      value.content !== undefined ||
      value.tags !== undefined ||
      value.origins !== undefined ||
      value.context !== undefined ||
      value.pinned !== undefined,
    { message: 'Memory revise requires at least one updated field.' },
  );
export type MemoryRevise = z.infer<typeof MemoryReviseSchema>;

export const MemoryForgetSchema = z.strictObject({
  operationId: MemoryOperationIdSchema,
  id: MemoryIdSchema,
  expectedVersion: z.number().int().min(1),
  mode: MemoryForgetModeSchema.default('invalidate'),
  reason: z.string().min(1).max(512).optional(),
});
export type MemoryForget = z.infer<typeof MemoryForgetSchema>;
export type MemoryForgetInput = z.input<typeof MemoryForgetSchema>;

export interface MemoryTrace {
  seq: number;
  id: string;
  version: number;
  kind: MemoryKind;
  key?: string;
  content: string;
  tags: string[];
  origins: ExperienceRef[];
  context?: string;
  validity: MemoryValidity;
  invalidatedReason?: string;
  retention: MemoryRetention;
  pinned: boolean;
  recallHistory: RecallStatistics;
  createdAt: number;
  updatedAt: number;
  /** 控制平面内部透传的样本令牌，严禁注入模型上下文。 */
  cognitionToken?: string | null;
}

export interface MemoryMatch {
  id: string;
  version: number;
  kind: MemoryKind;
  key?: string;
  pinned: boolean;
  validity: MemoryValidity;
  retention: MemoryRetention;
  excerpt: string;
  tags: string[];
  origins: ExperienceRef[];
  context?: string;
  recallHistory: RecallStatistics;
  createdAt: number;
  updatedAt: number;
  score: number;
}

export interface MemoryRecallResult {
  namespace: string;
  query: string;
  matches: MemoryMatch[];
  total: number;
  truncated: boolean;
}

export interface MemoryReadResult {
  namespace: string;
  trace: MemoryTrace | null;
}

export interface MemoryRememberResult {
  namespace: string;
  trace: MemoryTrace;
  created: boolean;
}

export interface MemoryMutateResult {
  namespace: string;
  trace: MemoryTrace;
  applied: boolean;
}
