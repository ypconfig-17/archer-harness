/** 持久化记忆 Provider；独立维护 MemoryTrace 事件日志与增量投影，不管理 Agent 调度。 */
import { isAbsolute, resolve } from 'node:path';
import type { JsonObject, JsonValue, SchemaDescriptor, OperationContext } from '@archer/contracts';
import { ArcherError, OperationRejected, validateInput, freezeSnapshot } from '@archer/contracts';
import { provider, tool, offer, INFERENCE_PREPARE } from '@archer/camp';
import { MemoryStore, normalizeForget, normalizeRemember, normalizeRevise } from './store.js';
import type {
  ExperienceRef,
  MemoryForgetMode,
  MemoryKind,
  MemoryMatch,
  MemoryTrace,
} from './types.js';
import {
  REMEMBER_DESCRIPTION,
  SCOPED_REMEMBER_DESCRIPTION,
  REVISE_DESCRIPTION,
  FORGET_DESCRIPTION,
  MEMORY_SCOPE_DESCRIPTION,
  RECALL_DESCRIPTION,
  GET_DESCRIPTION,
  CONTEXT_DESCRIPTION,
  REMEMBER_SUMMARY,
  REVISE_SUMMARY,
  FORGET_SUMMARY,
  RECALL_SUMMARY,
  GET_SUMMARY,
  REMEMBER_SCHEMA,
  REVISE_SCHEMA,
  FORGET_SCHEMA,
  GET_SCHEMA,
  RECALL_SCHEMA,
  CONTEXT_SCHEMA,
} from './prompt.js';

export type {
  ExperienceRef,
  MemoryForget,
  MemoryForgetInput,
  MemoryForgetMode,
  MemoryKind,
  MemoryMatch,
  MemoryMutateResult,
  MemoryReadResult,
  MemoryRecallResult,
  MemoryRemember,
  MemoryRememberInput,
  MemoryRememberResult,
  MemoryRetention,
  MemoryRevise,
  MemoryTrace,
  MemoryValidity,
  RecallStatistics,
} from './types.js';

const DEFAULT_CONTEXT_LIMIT = 5;
const DEFAULT_CONTEXT_MAX_CHARS = 6_000;
const PINNED_BUDGET_RATIO = 0.3;

function configOf(config: JsonObject) {
  if (
    Object.keys(config).some((key) => !['directory', 'namespace'].includes(key)) ||
    typeof config.directory !== 'string' ||
    !isAbsolute(config.directory) ||
    typeof config.namespace !== 'string' ||
    !config.namespace.trim() ||
    config.namespace.length > 256
  ) {
    throw new ArcherError(
      'INVALID_ARGUMENT',
      'Memory config requires an absolute directory and an explicit non-empty namespace; unknown fields are not supported.',
    );
  }
  return { directory: resolve(config.directory), namespace: config.namespace };
}

/** 从返回给模型或外部工具的 MemoryTrace 中剥离内部 cognitionToken，避免控制平面状态泄露进模型上下文。 */
function stripCognitionToken(trace: MemoryTrace): MemoryTrace {
  if (trace.cognitionToken === undefined) return trace;
  const copy = { ...trace };
  delete copy.cognitionToken;
  return copy;
}

function inputOf(schema: SchemaDescriptor, input: JsonValue): JsonObject {
  try {
    validateInput(schema, input);
  } catch {
    throw new OperationRejected(
      'Memory input does not match the capability schema.',
      'INVALID_ARGUMENT',
    );
  }
  return input as JsonObject;
}

function pinnedMatchOf(trace: MemoryTrace): { match: MemoryMatch; truncated: boolean } {
  const truncated = trace.content.length > 512;
  const excerpt = truncated ? `${trace.content.slice(0, 512)}…` : trace.content;
  return {
    truncated,
    match: {
      id: trace.id,
      version: trace.version,
      kind: trace.kind,
      ...(trace.key !== undefined ? { key: trace.key } : {}),
      pinned: trace.pinned,
      validity: trace.validity,
      retention: trace.retention,
      excerpt,
      tags: [...trace.tags],
      origins: trace.origins.map((origin) => ({ ...origin })),
      ...(trace.context !== undefined ? { context: trace.context } : {}),
      recallHistory: { ...trace.recallHistory },
      createdAt: trace.createdAt,
      updatedAt: trace.updatedAt,
      score: 0,
    },
  };
}

export function memoryProvider(config: JsonObject, id = 'memory') {
  return createMemoryProvider(config, id, false);
}

/** 宿主日常记忆：个人作用域共享，项目作用域只从调用上下文的固定 cwd 推导。 */
export function workspaceMemoryProvider(config: JsonObject, id = 'memory') {
  return createMemoryProvider(config, id, true);
}

function createMemoryProvider(config: JsonObject, id: string, scoped: boolean) {
  const { directory, namespace } = configOf(config);
  const stores = new Map<string, Promise<MemoryStore>>();
  let lifecycle: AbortSignal;
  let closing = false;
  let opening: Promise<void> | undefined;
  let closeTask: Promise<void> | undefined;

  const schema = (base: SchemaDescriptor): SchemaDescriptor =>
    scoped
      ? {
          ...base,
          required: [...((base.required ?? []) as string[]), 'scope'],
          properties: {
            ...(base.properties as JsonObject),
            scope: {
              type: 'string',
              enum: ['personal', 'project'],
              description: MEMORY_SCOPE_DESCRIPTION,
            },
          },
        }
      : base;

  const select = async (value: JsonObject, context: OperationContext) => {
    if (closing || !lifecycle || lifecycle.aborted)
      throw new OperationRejected('Memory resource is not open.', 'CAPABILITY_UNAVAILABLE');
    if (context.signal.aborted)
      throw new OperationRejected('Memory operation was cancelled before writing.', 'ABORTED');
    let selected = namespace;
    if (scoped) {
      if (
        value.scope === 'project' &&
        (!context.workspace?.cwd || !isAbsolute(context.workspace.cwd))
      ) {
        throw new OperationRejected(
          'Project memory requires an absolute session workspace.',
          'INVALID_ARGUMENT',
        );
      }
      // 使用会话明确记录的 cwd，不猜测 Git 根，也不随符号链接目标改变历史来源。
      selected +=
        value.scope === 'project' ? `:project:${resolve(context.workspace!.cwd)}` : ':personal';
    }
    let pending = stores.get(selected);
    if (!pending) {
      const store = new MemoryStore(directory, selected);
      pending = store.open(lifecycle).then(
        () => store,
        async (error) => {
          await store.close();
          throw error;
        },
      );
      stores.set(selected, pending);
    }
    return { store: await pending, namespace: selected };
  };

  const rememberSchema = schema(REMEMBER_SCHEMA);
  const reviseSchema = schema(REVISE_SCHEMA);
  const forgetSchema = schema(FORGET_SCHEMA);
  const getSchema = schema(GET_SCHEMA);
  const recallSchema = schema(RECALL_SCHEMA);
  const contextSchema = schema(CONTEXT_SCHEMA);

  return provider(
    id,
    {
      remember: tool({
        description: scoped ? SCOPED_REMEMBER_DESCRIPTION : REMEMBER_DESCRIPTION,
        summary: REMEMBER_SUMMARY,
        inputSchema: rememberSchema,
        execution: 'write',
        invoke: async (input, context) => {
          // 允许 Runtime HandlerDecorator 内部注入 cognitionToken，但在用 REMEMBER_SCHEMA 校验前先剥离，保持对 LLM 零暴露。
          let cognitionToken: string | null | undefined;
          let sanitizedInput: JsonValue = input;
          if (input && typeof input === 'object' && !Array.isArray(input) && 'cognitionToken' in input) {
            const rawToken = (input as JsonObject).cognitionToken;
            if (rawToken !== undefined && rawToken !== null && typeof rawToken !== 'string') {
              throw new OperationRejected('Memory cognitionToken is invalid.', 'INVALID_ARGUMENT');
            }
            cognitionToken = rawToken;
            const rest = { ...input };
            delete rest.cognitionToken;
            sanitizedInput = rest;
          }
          const value = inputOf(rememberSchema, sanitizedInput);
          const { store, namespace } = await select(value, context);
          const normalized = normalizeRemember({
            id: value.id as string,
            ...(value.operationId !== undefined ? { operationId: value.operationId as string } : {}),
            ...(value.kind !== undefined ? { kind: value.kind as MemoryKind } : {}),
            ...(value.key !== undefined ? { key: value.key as string } : {}),
            content: value.content as string,
            tags: (value.tags ?? []) as string[],
            origins: (value.origins ?? []) as ExperienceRef[],
            ...(value.context !== undefined ? { context: value.context as string } : {}),
            ...(value.pinned !== undefined ? { pinned: value.pinned as boolean } : {}),
            ...(cognitionToken !== undefined ? { cognitionToken } : {}),
          });
          const remembered = await store.remember(normalized, context.signal);
          return freezeSnapshot({
            namespace,
            created: remembered.created,
            trace: context.call ? stripCognitionToken(remembered.trace) : remembered.trace,
          });
        },
      }),
      revise: tool({
        description: REVISE_DESCRIPTION,
        summary: REVISE_SUMMARY,
        inputSchema: reviseSchema,
        execution: 'write',
        invoke: async (input, context) => {
          const value = inputOf(reviseSchema, input);
          const { store, namespace } = await select(value, context);
          const normalized = normalizeRevise({
            operationId: value.operationId as string,
            id: value.id as string,
            expectedVersion: value.expectedVersion as number,
            ...(value.kind !== undefined ? { kind: value.kind as MemoryKind } : {}),
            ...(value.key !== undefined ? { key: value.key as string | null } : {}),
            ...(value.content !== undefined ? { content: value.content as string } : {}),
            ...(value.tags !== undefined ? { tags: value.tags as string[] } : {}),
            ...(value.origins !== undefined ? { origins: value.origins as ExperienceRef[] } : {}),
            ...(value.context !== undefined ? { context: value.context as string | null } : {}),
            ...(value.pinned !== undefined ? { pinned: value.pinned as boolean } : {}),
          });
          const revised = await store.revise(normalized, context.signal);
          return freezeSnapshot({
            namespace,
            applied: revised.applied,
            trace: context.call ? stripCognitionToken(revised.trace) : revised.trace,
          });
        },
      }),
      forget: tool({
        description: FORGET_DESCRIPTION,
        summary: FORGET_SUMMARY,
        inputSchema: forgetSchema,
        execution: 'write',
        invoke: async (input, context) => {
          const value = inputOf(forgetSchema, input);
          const { store, namespace } = await select(value, context);
          const normalized = normalizeForget({
            operationId: value.operationId as string,
            id: value.id as string,
            expectedVersion: value.expectedVersion as number,
            ...(value.mode !== undefined ? { mode: value.mode as MemoryForgetMode } : {}),
            ...(value.reason !== undefined ? { reason: value.reason as string } : {}),
          });
          const forgotten = await store.forget(normalized, context.signal);
          return freezeSnapshot({
            namespace,
            applied: forgotten.applied,
            trace: context.call ? stripCognitionToken(forgotten.trace) : forgotten.trace,
          });
        },
      }),
      get: tool({
        description: GET_DESCRIPTION,
        summary: GET_SUMMARY,
        inputSchema: getSchema,
        execution: 'read',
        invoke: async (input, context) => {
          const value = inputOf(getSchema, input);
          const { store, namespace } = await select(value, context);
          const trace = await store.get(value.id as string, context.signal);
          return freezeSnapshot({
            namespace,
            trace: trace && context.call ? stripCognitionToken(trace) : trace,
          });
        },
      }),
      recall: tool({
        description: RECALL_DESCRIPTION,
        summary: RECALL_SUMMARY,
        inputSchema: recallSchema,
        execution: 'read',
        invoke: async (input, context) => {
          const value = inputOf(recallSchema, input);
          const { store, namespace } = await select(value, context);
          return freezeSnapshot({
            namespace,
            ...(await store.recall(
              (value.query as string) ?? '',
              (value.limit as number) ?? DEFAULT_CONTEXT_LIMIT,
              {
                ...(value.kind !== undefined ? { kind: value.kind as MemoryKind } : {}),
                ...(value.tags !== undefined ? { tags: value.tags as string[] } : {}),
                ...(value.includeInvalidated !== undefined
                  ? { includeInvalidated: value.includeInvalidated as boolean }
                  : {}),
                ...(value.includeFaded !== undefined
                  ? { includeFaded: value.includeFaded as boolean }
                  : {}),
              },
              { recordStats: true },
              context.signal,
            )),
          });
        },
      }),
      context: offer(
        INFERENCE_PREPARE,
        {
          description: CONTEXT_DESCRIPTION,
          input: { limit: 10, ...(scoped ? { scope: 'personal' } : {}) },
        },
        {
          prepare: async (input, context) => {
            const value = inputOf(contextSchema, input);
            const { store, namespace } = await select(value, context);
            const dynamic = [...(context.inference?.messages ?? [])]
              .reverse()
              .find((message) => message.role === 'user')?.content;
            if (value.query === undefined && dynamic === undefined) {
              throw new OperationRejected(
                'Context retrieval requires inference messages or an explicit query.',
                'INVALID_ARGUMENT',
              );
            }
            const query =
              (value.query as string | undefined) ?? [...dynamic!].slice(0, 512).join('');
            const limit = (value.limit as number) ?? DEFAULT_CONTEXT_LIMIT;
            const maxChars = (value.maxChars as number) ?? DEFAULT_CONTEXT_MAX_CHARS;
            const pinnedBudget = Math.floor(maxChars * PINNED_BUDGET_RATIO);

            const traces = await store.traces(context.signal);
            const pinnedTraces = traces
              .filter(
                (trace) => trace.validity === 'valid' && trace.retention === 'active' && trace.pinned,
              )
              .sort((a, b) => b.updatedAt - a.updatedAt || b.seq - a.seq);

            const matches: MemoryMatch[] = [];
            const seenIds = new Set<string>();
            let usedChars = 0;
            let truncated = false;

            // 先注入受配额保护的 pinned 核心记忆，避免无限占用多轮上下文预算。
            for (const trace of pinnedTraces) {
              if (matches.length >= limit) {
                truncated = true;
                break;
              }
              const { match, truncated: itemTruncated } = pinnedMatchOf(trace);
              const cost = match.excerpt.length;
              if (usedChars + cost > pinnedBudget) {
                truncated = true;
                continue;
              }
              matches.push(match);
              seenIds.add(match.id);
              usedChars += cost;
              truncated ||= itemTruncated;
            }

            let total = matches.length;
            if (query.trim()) {
              const recalled = await store.recall(
                query,
                limit,
                { includeInvalidated: false, includeFaded: false },
                { recordStats: true },
                context.signal,
              );
              const extraMatches = recalled.matches.filter((item) => !seenIds.has(item.id));
              total =
                matches.length +
                Math.max(0, recalled.total - (recalled.matches.length - extraMatches.length));
              for (const item of extraMatches) {
                if (matches.length >= limit || usedChars + item.excerpt.length > maxChars) {
                  truncated = true;
                  break;
                }
                matches.push(item);
                seenIds.add(item.id);
                usedChars += item.excerpt.length;
              }
              truncated ||= recalled.truncated;
            }

            const result = { query, matches, total, truncated };
            // 为 Runtime 的安排元数据预留空间；缩减参考条目时显式标记截断。
            while (
              Buffer.byteLength(JSON.stringify({ namespace, ...result }), 'utf8') > 49_152 &&
              result.matches.length
            ) {
              result.matches.pop();
              result.truncated = true;
            }
            return freezeSnapshot({ namespace, ...result });
          },
        },
      ),
    },
    {
      identity: { directory, namespace, format: 3, ...(scoped ? { scopeFormat: 1 } : {}) },
      open: ({ signal }) => {
        if (closing)
          return Promise.reject(new ArcherError('CONFLICT', 'Memory resource cannot reopen.'));
        if (opening) return opening;
        lifecycle = signal;
        return (opening = select(scoped ? { scope: 'personal' } : {}, { signal }).then(
          () => undefined,
        ));
      },
      close: () => {
        if (closeTask) return closeTask;
        // Camp 已等待借用排空；此处只关闭本 Provider 打开的资源，不重放 Agent 写入。
        closing = true;
        return (closeTask = (async () => {
          const opened = await Promise.allSettled(stores.values());
          const closed = await Promise.allSettled(
            opened.flatMap((item) => (item.status === 'fulfilled' ? [item.value.close()] : [])),
          );
          const errors = closed.filter((item) => item.status === 'rejected');
          if (errors.length)
            throw new AggregateError(
              errors.map((item) => item.reason),
              'Memory close failed.',
            );
        })());
      },
    },
  );
}
