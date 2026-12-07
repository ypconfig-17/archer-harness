/** 持久化记忆 Provider；独立维护 MemoryTrace 事件日志与增量投影，不管理 Agent 调度。 */
import { isAbsolute, resolve } from 'node:path';
import type { JsonObject, JsonValue, SchemaDescriptor, OperationContext } from '@archer/contracts';
import { ArcherError, OperationRejected, validateInput, freezeSnapshot } from '@archer/contracts';
import { provider, tool, offer, INFERENCE_PREPARE } from '@archer/camp';
import { MemoryStore, normalizeForget, normalizeRemember, normalizeRevise } from './store.js';
export { computeMemoryStrength, retentionWeight } from './search.js';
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

export interface MemoryProviderOptions {
  /** 可注入时钟，用于确定性回忆衰减计算与测试。 */
  now?: () => number;
}

export function memoryProvider(config: JsonObject, id = 'memory', options?: MemoryProviderOptions) {
  return createMemoryProvider(config, id, false, options);
}

/** 宿主日常记忆：个人作用域共享，项目作用域只从调用上下文的固定 cwd 推导。 */
export function workspaceMemoryProvider(
  config: JsonObject,
  id = 'memory',
  options?: MemoryProviderOptions,
) {
  return createMemoryProvider(config, id, true, options);
}

function createMemoryProvider(
  config: JsonObject,
  id: string,
  scoped: boolean,
  options?: MemoryProviderOptions,
) {
  const { directory, namespace } = configOf(config);
  const stores = new Map<string, Promise<MemoryStore>>();
  let lifecycle: AbortSignal;
  let closing = false;
  let opening: Promise<void> | undefined;
  let closeTask: Promise<void> | undefined;

  const schema = (base: SchemaDescriptor, requireScope = true): SchemaDescriptor =>
    scoped
      ? {
          ...base,
          ...(requireScope ? { required: [...((base.required ?? []) as string[]), 'scope'] } : {}),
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
      const store = new MemoryStore(directory, selected, options?.now);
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
  const contextSchema = schema(CONTEXT_SCHEMA, false);

  return provider(
    id,
    {
      remember: tool({
        description: scoped ? SCOPED_REMEMBER_DESCRIPTION : REMEMBER_DESCRIPTION,
        summary: REMEMBER_SUMMARY,
        inputSchema: rememberSchema,
        execution: 'write',
        invoke: async (input, context) => {
          const value = inputOf(rememberSchema, input);
          const { store, namespace } = await select(value, context);
          const normalized = normalizeRemember({
            id: value.id as string,
            ...(value.operationId !== undefined
              ? { operationId: value.operationId as string }
              : {}),
            ...(value.kind !== undefined ? { kind: value.kind as MemoryKind } : {}),
            ...(value.key !== undefined ? { key: value.key as string } : {}),
            content: value.content as string,
            tags: (value.tags ?? []) as string[],
            origins: (value.origins ?? []) as ExperienceRef[],
            ...(value.context !== undefined ? { context: value.context as string } : {}),
            ...(value.pinned !== undefined ? { pinned: value.pinned as boolean } : {}),
          });
          const remembered = await store.remember(normalized, context.signal);
          return freezeSnapshot({
            namespace,
            created: remembered.created,
            trace: remembered.trace,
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
            trace: revised.trace,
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
            trace: forgotten.trace,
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
            trace: trace,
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
          input: { limit: 10 },
        },
        {
          prepare: async (input, context) => {
            const value = inputOf(contextSchema, input);
            const dynamic = [...(context.inference?.messages ?? [])]
              .reverse()
              .find((message) => message.role === 'user')?.content;
            if (value.query === undefined && dynamic === undefined) {
              throw new OperationRejected(
                'Context retrieval requires inference messages or an explicit query.',
                'INVALID_ARGUMENT',
              );
            }
            // 未显式指定 scope 时：存在有效工作区则同时召回当前 project 与 personal，否则退化为 personal。
            const targets =
              !scoped || value.scope !== undefined
                ? [await select(value, context)]
                : context.workspace?.cwd && isAbsolute(context.workspace.cwd)
                  ? [
                      await select({ scope: 'project' }, context),
                      await select({ scope: 'personal' }, context),
                    ]
                  : [await select({ scope: 'personal' }, context)];
            const namespace = targets.map((item) => item.namespace).join('+');

            const query =
              (value.query as string | undefined) ?? [...dynamic!].slice(0, 512).join('');
            const limit = (value.limit as number) ?? DEFAULT_CONTEXT_LIMIT;
            const maxChars = (value.maxChars as number) ?? DEFAULT_CONTEXT_MAX_CHARS;
            const pinnedBudget = Math.floor(maxChars * PINNED_BUDGET_RATIO);

            const pinnedByTarget = await Promise.all(
              targets.map(async (target) => ({
                namespace: target.namespace,
                traces: (await target.store.traces(context.signal))
                  .filter(
                    (trace) =>
                      trace.validity === 'valid' && trace.retention === 'active' && trace.pinned,
                  )
                  .sort((a, b) => b.updatedAt - a.updatedAt || b.seq - a.seq),
              })),
            );

            const matches: MemoryMatch[] = [];
            const seenKeys = new Set<string>();
            let usedChars = 0;
            let truncated = false;

            // 先注入受单份配额保护的 pinned 核心记忆（按 project -> personal 顺序共享同一上限）。
            for (const group of pinnedByTarget) {
              for (const trace of group.traces) {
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
                seenKeys.add(`${group.namespace}:${match.id}`);
                usedChars += cost;
                truncated ||= itemTruncated;
              }
              if (matches.length >= limit) break;
            }

            let total = matches.length;
            if (query.trim()) {
              const recalledByTarget = await Promise.all(
                targets.map(async (target) => {
                  const recalled = await target.store.recall(
                    query,
                    limit,
                    { includeInvalidated: false, includeFaded: false },
                    { recordStats: true },
                    context.signal,
                  );
                  const extraMatches = recalled.matches.filter(
                    (item) => !seenKeys.has(`${target.namespace}:${item.id}`),
                  );
                  return { namespace: target.namespace, recalled, extraMatches };
                }),
              );

              for (const group of recalledByTarget) {
                total += Math.max(
                  0,
                  group.recalled.total -
                    (group.recalled.matches.length - group.extraMatches.length),
                );
                truncated ||= group.recalled.truncated;
              }

              // 跨命名空间 BM25 分数受各自语料库词频与长度影响不可直接比较，按各域内排名轮流合并并共享同一预算。
              const maxRank = Math.max(
                0,
                ...recalledByTarget.map((group) => group.extraMatches.length),
              );
              budgetLoop: for (let rank = 0; rank < maxRank; rank++) {
                for (const group of recalledByTarget) {
                  const item = group.extraMatches[rank];
                  if (!item) continue;
                  if (matches.length >= limit || usedChars + item.excerpt.length > maxChars) {
                    truncated = true;
                    break budgetLoop;
                  }
                  matches.push(item);
                  seenKeys.add(`${group.namespace}:${item.id}`);
                  usedChars += item.excerpt.length;
                }
              }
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
