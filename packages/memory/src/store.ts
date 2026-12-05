/** 命名空间认知记忆日志：串行写入、MemoryTrace 增量投影、OperationReceipt 幂等与故障分离。 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { ArcherError, OperationRejected, canonicalJson } from '@archer/contracts';
import type {
  ExperienceRef,
  MemoryForget,
  MemoryForgetMode,
  MemoryKind,
  MemoryRemember,
  MemoryRevise,
  MemoryTrace,
} from './types.js';
import { FORGET_SCHEMA, REMEMBER_SCHEMA, REVISE_SCHEMA } from './prompt.js';
import {
  buildIndexedDocument,
  recallIndexed,
  type IndexedDocument,
  type RecallFilter,
} from './search.js';
import { z } from 'zod';

const rememberValidator = z.fromJSONSchema(JSON.parse(JSON.stringify(REMEMBER_SCHEMA)));
const reviseValidator = z.fromJSONSchema(JSON.parse(JSON.stringify(REVISE_SCHEMA)));
const forgetValidator = z.fromJSONSchema(JSON.parse(JSON.stringify(FORGET_SCHEMA)));

interface RememberEvent {
  seq: number;
  type: 'remember';
  operationId?: string;
  id: string;
  kind: MemoryKind;
  key?: string;
  content: string;
  tags: string[];
  origins: ExperienceRef[];
  context?: string;
  pinned: boolean;
  cognitionToken?: string | null;
  ts: number;
}

interface ReviseEvent {
  seq: number;
  type: 'revise';
  operationId: string;
  id: string;
  expectedVersion: number;
  kind?: MemoryKind;
  key?: string | null;
  content?: string;
  tags?: string[];
  origins?: ExperienceRef[];
  context?: string | null;
  pinned?: boolean;
  ts: number;
}

interface ForgetEvent {
  seq: number;
  type: 'forget';
  operationId: string;
  id: string;
  expectedVersion: number;
  mode: MemoryForgetMode;
  reason?: string;
  ts: number;
}

type MemoryEvent = RememberEvent | ReviseEvent | ForgetEvent;

interface OperationReceipt {
  fingerprint: string;
  snapshot: MemoryTrace;
}

interface StoreProjection {
  tracesById: Map<string, MemoryTrace>;
  validByKey: Map<string, string>;
  initialRemembers: Map<string, OperationReceipt>;
  operations: Map<string, OperationReceipt>;
  documents: Map<string, IndexedDocument>;
  validBytes: number;
  nextSeq: number;
}

interface FileScope {
  tail: Promise<unknown>;
  refs: number;
  writeUnknown: boolean;
  projection?: StoreProjection;
  projectionDirty: boolean;
}

// 以真实文件坐标共享访问队列与内存投影，避免同进程多实例或目录别名绕过幂等与 CAS 检查。
const files = new Map<string, FileScope>();

function serial<T>(scope: FileScope, operation: () => Promise<T>): Promise<T> {
  const task = scope.tail.then(operation, operation);
  scope.tail = task.catch(() => undefined);
  return task;
}

const UNSUPPORTED_DIR_SYNC_CODES = new Set(['EPERM', 'ENOTSUP', 'EINVAL', 'EISDIR']);

/**
 * 尝试对目录句柄执行 fsync。
 * Windows 等平台或部分文件系统不支持打开目录或对目录句柄 fsync（常见 EPERM / ENOTSUP / EINVAL / EISDIR），
 * 此时跳过目录同步，避免把平台限制误判为打开或写入失败（COMMIT_UNKNOWN）；其余 I/O 错误仍继续抛出。
 */
async function syncDirectory(directoryPath: string): Promise<void> {
  let directory: FileHandle;
  try {
    directory = await open(directoryPath, 'r');
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_SYNC_CODES.has(code)) return;
    throw error;
  }
  try {
    await directory.sync();
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_SYNC_CODES.has(code)) return;
    throw error;
  } finally {
    await directory.close();
  }
}

/** 从指定字节偏移起完整写入缓冲，避免使用 O_APPEND 句柄时在 Windows 上调用 ftruncate 报 EPERM。 */
async function writeAllAt(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(
      data,
      offset,
      data.length - offset,
      position + offset,
    );
    if (bytesWritten === 0) throw new Error('写入字节数为 0');
    offset += bytesWritten;
  }
}

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new OperationRejected('Memory operation was cancelled before writing.', 'ABORTED');
}

function corrupt(message: string): never {
  throw new ArcherError('EVENT_LOG_CORRUPT', message);
}

function cloneTrace(trace: MemoryTrace): MemoryTrace {
  return {
    ...trace,
    tags: [...trace.tags],
    origins: trace.origins.map((origin) => ({ ...origin })),
    recallHistory: { ...trace.recallHistory },
  };
}

function normalizeTags(tags: readonly string[]): string[] {
  if (tags.some((tag) => !tag.trim())) {
    throw new OperationRejected('Memory tags must not be blank.', 'INVALID_ARGUMENT');
  }
  return [...new Set(tags.map((tag) => tag.trim()))].sort();
}

function normalizeOrigins(origins: readonly ExperienceRef[]): ExperienceRef[] {
  return origins.map((origin) => ({
    type: origin.type,
    ...(origin.label !== undefined ? { label: origin.label.trim() } : {}),
    ...(origin.agentId !== undefined ? { agentId: origin.agentId } : {}),
    ...(origin.turnId !== undefined ? { turnId: origin.turnId } : {}),
    ...(origin.seq !== undefined ? { seq: origin.seq } : {}),
  }));
}

export function normalizeRemember(input: {
  id: string;
  operationId?: string;
  kind?: MemoryKind;
  key?: string;
  content: string;
  tags?: readonly string[];
  origins?: readonly ExperienceRef[];
  context?: string;
  pinned?: boolean;
  cognitionToken?: string | null;
}): MemoryRemember {
  const candidate = {
    id: input.id,
    content: input.content,
    tags: input.tags ?? [],
    origins: input.origins ?? [],
    ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.key !== undefined ? { key: input.key } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
  };
  if (!rememberValidator.safeParse(candidate).success) {
    throw new OperationRejected('Memory remember does not match the schema.', 'INVALID_ARGUMENT');
  }
  if (!candidate.content.trim() || Buffer.byteLength(candidate.content, 'utf8') > 16_384) {
    throw new OperationRejected(
      'Memory content must be non-empty and at most 16 KiB.',
      'INVALID_ARGUMENT',
    );
  }
  if (candidate.context !== undefined && !candidate.context.trim()) {
    throw new OperationRejected('Memory context must not be blank.', 'INVALID_ARGUMENT');
  }
  const token = input.cognitionToken;
  if (
    token !== undefined &&
    token !== null &&
    (typeof token !== 'string' || !token.length || token.length > 16_384)
  ) {
    throw new OperationRejected('Memory cognitionToken is invalid.', 'INVALID_ARGUMENT');
  }
  return {
    id: candidate.id,
    ...(candidate.operationId !== undefined ? { operationId: candidate.operationId } : {}),
    kind: candidate.kind ?? 'semantic',
    ...(candidate.key !== undefined ? { key: candidate.key } : {}),
    content: candidate.content,
    tags: normalizeTags(candidate.tags),
    origins: normalizeOrigins(candidate.origins),
    ...(candidate.context !== undefined ? { context: candidate.context.trim() } : {}),
    pinned: candidate.pinned ?? false,
    ...(token !== undefined ? { cognitionToken: token } : {}),
  };
}

export function normalizeRevise(input: MemoryRevise): MemoryRevise {
  if (!reviseValidator.safeParse({ ...input }).success) {
    throw new OperationRejected('Memory revise does not match the schema.', 'INVALID_ARGUMENT');
  }
  if (
    input.kind === undefined &&
    input.key === undefined &&
    input.content === undefined &&
    input.tags === undefined &&
    input.origins === undefined &&
    input.context === undefined &&
    input.pinned === undefined
  ) {
    throw new OperationRejected(
      'Memory revise requires at least one updated field.',
      'INVALID_ARGUMENT',
    );
  }
  if (
    input.content !== undefined &&
    (!input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 16_384)
  ) {
    throw new OperationRejected(
      'Memory content must be non-empty and at most 16 KiB.',
      'INVALID_ARGUMENT',
    );
  }
  if (input.context !== undefined && input.context !== null && !input.context.trim()) {
    throw new OperationRejected('Memory context must not be blank.', 'INVALID_ARGUMENT');
  }
  return {
    operationId: input.operationId,
    id: input.id,
    expectedVersion: input.expectedVersion,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.key !== undefined ? { key: input.key } : {}),
    ...(input.content !== undefined ? { content: input.content } : {}),
    ...(input.tags !== undefined ? { tags: normalizeTags(input.tags) } : {}),
    ...(input.origins !== undefined ? { origins: normalizeOrigins(input.origins) } : {}),
    ...(input.context !== undefined
      ? { context: input.context === null ? null : input.context.trim() }
      : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
  };
}

export function normalizeForget(input: {
  operationId: string;
  id: string;
  expectedVersion: number;
  mode?: MemoryForgetMode;
  reason?: string;
}): MemoryForget {
  const candidate = {
    operationId: input.operationId,
    id: input.id,
    expectedVersion: input.expectedVersion,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };
  if (!forgetValidator.safeParse(candidate).success) {
    throw new OperationRejected('Memory forget does not match the schema.', 'INVALID_ARGUMENT');
  }
  if (candidate.reason !== undefined && !candidate.reason.trim()) {
    throw new OperationRejected('Memory forget reason must not be blank.', 'INVALID_ARGUMENT');
  }
  return {
    operationId: candidate.operationId,
    id: candidate.id,
    expectedVersion: candidate.expectedVersion,
    mode: candidate.mode ?? 'invalidate',
    ...(candidate.reason !== undefined ? { reason: candidate.reason.trim() } : {}),
  };
}

function rememberFingerprint(input: MemoryRemember): string {
  return canonicalJson({
    type: 'remember',
    id: input.id,
    kind: input.kind,
    ...(input.key !== undefined ? { key: input.key } : {}),
    content: input.content,
    tags: input.tags,
    origins: input.origins,
    ...(input.context !== undefined ? { context: input.context } : {}),
    pinned: input.pinned,
  });
}

function reviseFingerprint(input: MemoryRevise): string {
  return canonicalJson({ type: 'revise', ...input });
}

function forgetFingerprint(input: MemoryForget): string {
  return canonicalJson({ type: 'forget', ...input });
}

function createEmptyProjection(validBytes = 0): StoreProjection {
  return {
    tracesById: new Map(),
    validByKey: new Map(),
    initialRemembers: new Map(),
    operations: new Map(),
    documents: new Map(),
    validBytes,
    nextSeq: 1,
  };
}

function applyEvent(projection: StoreProjection, event: MemoryEvent, fromLog: boolean): MemoryTrace {
  const fail = (message: string): never => {
    if (fromLog) corrupt(message);
    throw new OperationRejected(message, 'CONFLICT');
  };

  if (event.seq !== projection.nextSeq) {
    return fail('Memory journal sequence is invalid.');
  }

  if (event.type === 'remember') {
    if (projection.tracesById.has(event.id)) {
      return fail('Memory journal contains a duplicate id.');
    }
    if (event.key !== undefined && projection.validByKey.has(event.key)) {
      return fail(`Memory key "${event.key}" already has a valid trace.`);
    }
    const trace: MemoryTrace = {
      seq: event.seq,
      id: event.id,
      version: 1,
      kind: event.kind,
      ...(event.key !== undefined ? { key: event.key } : {}),
      content: event.content,
      tags: [...event.tags],
      origins: event.origins.map((origin) => ({ ...origin })),
      ...(event.context !== undefined ? { context: event.context } : {}),
      validity: 'valid',
      retention: 'active',
      pinned: event.pinned,
      recallHistory: { count: 0 },
      createdAt: event.ts,
      updatedAt: event.ts,
      ...(event.cognitionToken !== undefined ? { cognitionToken: event.cognitionToken } : {}),
    };
    const snapshot = cloneTrace(trace);
    const fingerprint = rememberFingerprint({
      id: event.id,
      kind: event.kind,
      ...(event.key !== undefined ? { key: event.key } : {}),
      content: event.content,
      tags: event.tags,
      origins: event.origins,
      ...(event.context !== undefined ? { context: event.context } : {}),
      pinned: event.pinned,
    });
    projection.tracesById.set(trace.id, trace);
    if (trace.key !== undefined) projection.validByKey.set(trace.key, trace.id);
    projection.initialRemembers.set(trace.id, { fingerprint, snapshot });
    if (event.operationId !== undefined) {
      projection.operations.set(event.operationId, { fingerprint, snapshot });
    }
    projection.documents.set(trace.id, buildIndexedDocument(trace));
    projection.nextSeq++;
    return snapshot;
  }

  if (event.type === 'revise') {
    const current = projection.tracesById.get(event.id);
    if (!current || current.validity !== 'valid' || current.version !== event.expectedVersion) {
      return fail('Memory trace cannot be revised at the expected version.');
    }
    const nextKey = event.key === undefined ? current.key : event.key === null ? undefined : event.key;
    const nextContext =
      event.context === undefined ? current.context : event.context === null ? undefined : event.context;
    if (nextKey !== undefined) {
      const owner = projection.validByKey.get(nextKey);
      if (owner !== undefined && owner !== current.id) {
        return fail(`Memory key "${nextKey}" already has a valid trace.`);
      }
    }
    if (current.key !== undefined && current.key !== nextKey) {
      projection.validByKey.delete(current.key);
    }
    const updated: MemoryTrace = {
      seq: event.seq,
      id: current.id,
      version: current.version + 1,
      kind: event.kind ?? current.kind,
      ...(nextKey !== undefined ? { key: nextKey } : {}),
      content: event.content ?? current.content,
      tags: event.tags !== undefined ? [...event.tags] : [...current.tags],
      origins:
        event.origins !== undefined
          ? event.origins.map((origin) => ({ ...origin }))
          : current.origins.map((origin) => ({ ...origin })),
      ...(nextContext !== undefined ? { context: nextContext } : {}),
      validity: 'valid',
      // 修正后的认识重新恢复为活跃保留状态。
      retention: 'active',
      pinned: event.pinned ?? current.pinned,
      recallHistory: { ...current.recallHistory },
      createdAt: current.createdAt,
      updatedAt: event.ts,
    };
    const snapshot = cloneTrace(updated);
    const fingerprint = reviseFingerprint({
      operationId: event.operationId,
      id: event.id,
      expectedVersion: event.expectedVersion,
      ...(event.kind !== undefined ? { kind: event.kind } : {}),
      ...(event.key !== undefined ? { key: event.key } : {}),
      ...(event.content !== undefined ? { content: event.content } : {}),
      ...(event.tags !== undefined ? { tags: event.tags } : {}),
      ...(event.origins !== undefined ? { origins: event.origins } : {}),
      ...(event.context !== undefined ? { context: event.context } : {}),
      ...(event.pinned !== undefined ? { pinned: event.pinned } : {}),
    });
    projection.tracesById.set(updated.id, updated);
    if (updated.key !== undefined) projection.validByKey.set(updated.key, updated.id);
    projection.operations.set(event.operationId, { fingerprint, snapshot });
    projection.documents.set(updated.id, buildIndexedDocument(updated));
    projection.nextSeq++;
    return snapshot;
  }

  const current = projection.tracesById.get(event.id);
  if (!current || current.validity !== 'valid' || current.version !== event.expectedVersion) {
    return fail('Memory trace cannot be forgotten at the expected version.');
  }
  const invalidated = event.mode === 'invalidate';
  if (invalidated && current.key !== undefined) {
    projection.validByKey.delete(current.key);
  }
  const updated: MemoryTrace = {
    ...cloneTrace(current),
    seq: event.seq,
    version: current.version + 1,
    validity: invalidated ? 'invalidated' : 'valid',
    retention: invalidated ? current.retention : 'faded',
    ...(invalidated && event.reason !== undefined ? { invalidatedReason: event.reason } : {}),
    updatedAt: event.ts,
  };
  const snapshot = cloneTrace(updated);
  const fingerprint = forgetFingerprint({
    operationId: event.operationId,
    id: event.id,
    expectedVersion: event.expectedVersion,
    mode: event.mode,
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
  });
  projection.tracesById.set(updated.id, updated);
  projection.operations.set(event.operationId, { fingerprint, snapshot });
  projection.documents.set(updated.id, buildIndexedDocument(updated));
  projection.nextSeq++;
  return snapshot;
}

function parseLogEvent(line: string, expectedSeq: number): MemoryEvent {
  if (!line || Buffer.byteLength(line, 'utf8') > 65_536) {
    corrupt('Memory journal contains an invalid line.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    corrupt('Memory journal contains malformed JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    corrupt('Memory journal entry must be an object.');
  }
  const raw = parsed as Record<string, unknown>;
  if (
    typeof raw.seq !== 'number' ||
    raw.seq !== expectedSeq ||
    !Number.isSafeInteger(raw.ts) ||
    (raw.ts as number) < 0
  ) {
    corrupt('Memory journal sequence or timestamp is invalid.');
  }

  if (raw.type === 'remember') {
    const allowed = new Set([
      'seq',
      'type',
      'operationId',
      'id',
      'kind',
      'key',
      'content',
      'tags',
      'origins',
      'context',
      'pinned',
      'cognitionToken',
      'ts',
    ]);
    if (
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      typeof raw.kind !== 'string' ||
      typeof raw.pinned !== 'boolean' ||
      !Array.isArray(raw.tags) ||
      !Array.isArray(raw.origins)
    ) {
      corrupt('Memory remember event shape is invalid.');
    }
    try {
      const normalized = normalizeRemember({
        id: raw.id as string,
        ...(raw.operationId !== undefined ? { operationId: raw.operationId as string } : {}),
        kind: raw.kind as MemoryKind,
        ...(raw.key !== undefined ? { key: raw.key as string } : {}),
        content: raw.content as string,
        tags: raw.tags as string[],
        origins: raw.origins as ExperienceRef[],
        ...(raw.context !== undefined ? { context: raw.context as string } : {}),
        pinned: raw.pinned,
        ...(raw.cognitionToken !== undefined
          ? { cognitionToken: raw.cognitionToken as string | null }
          : {}),
      });
      if (canonicalJson(normalized.tags) !== canonicalJson(raw.tags)) {
        corrupt('Memory journal tags are not normalized.');
      }
      return { seq: raw.seq, type: 'remember', ...normalized, ts: raw.ts as number };
    } catch (error) {
      if (error instanceof ArcherError && error.code === 'EVENT_LOG_CORRUPT') throw error;
      corrupt('Memory remember event does not match contract.');
    }
  }

  if (raw.type === 'revise') {
    const allowed = new Set([
      'seq',
      'type',
      'operationId',
      'id',
      'expectedVersion',
      'kind',
      'key',
      'content',
      'tags',
      'origins',
      'context',
      'pinned',
      'cognitionToken',
      'ts',
    ]);
    if (Object.keys(raw).some((key) => !allowed.has(key))) {
      corrupt('Memory revise event shape is invalid.');
    }
    try {
      const normalized = normalizeRevise({
        operationId: raw.operationId as string,
        id: raw.id as string,
        expectedVersion: raw.expectedVersion as number,
        ...(raw.kind !== undefined ? { kind: raw.kind as MemoryKind } : {}),
        ...(raw.key !== undefined ? { key: raw.key as string | null } : {}),
        ...(raw.content !== undefined ? { content: raw.content as string } : {}),
        ...(raw.tags !== undefined ? { tags: raw.tags as string[] } : {}),
        ...(raw.origins !== undefined ? { origins: raw.origins as ExperienceRef[] } : {}),
        ...(raw.context !== undefined ? { context: raw.context as string | null } : {}),
        ...(raw.pinned !== undefined ? { pinned: raw.pinned as boolean } : {}),
      });
      if (
        raw.tags !== undefined &&
        normalized.tags !== undefined &&
        canonicalJson(normalized.tags) !== canonicalJson(raw.tags as string[])
      ) {
        corrupt('Memory journal tags are not normalized.');
      }
      return { seq: raw.seq, type: 'revise', ...normalized, ts: raw.ts as number };
    } catch (error) {
      if (error instanceof ArcherError && error.code === 'EVENT_LOG_CORRUPT') throw error;
      corrupt('Memory revise event does not match contract.');
    }
  }

  if (raw.type === 'forget') {
    const allowed = new Set([
      'seq',
      'type',
      'operationId',
      'id',
      'expectedVersion',
      'mode',
      'reason',
      'ts',
    ]);
    if (Object.keys(raw).some((key) => !allowed.has(key)) || typeof raw.mode !== 'string') {
      corrupt('Memory forget event shape is invalid.');
    }
    try {
      const normalized = normalizeForget({
        operationId: raw.operationId as string,
        id: raw.id as string,
        expectedVersion: raw.expectedVersion as number,
        mode: raw.mode as MemoryForgetMode,
        ...(raw.reason !== undefined ? { reason: raw.reason as string } : {}),
      });
      return { seq: raw.seq, type: 'forget', ...normalized, ts: raw.ts as number };
    } catch {
      corrupt('Memory forget event does not match contract.');
    }
  }

  corrupt('Memory journal contains an unknown event type.');
}

function replayProjection(raw: string): StoreProjection {
  // 仅完整换行记录可见；末尾不完整记录没有发布，追加前才修复残尾。
  const boundary = raw.lastIndexOf('\n');
  if (boundary < 0) return createEmptyProjection(0);
  const validPrefix = raw.slice(0, boundary + 1);
  const projection = createEmptyProjection(Buffer.byteLength(validPrefix, 'utf8'));
  for (const line of raw.slice(0, boundary).split('\n')) {
    const event = parseLogEvent(line, projection.nextSeq);
    applyEvent(projection, event, true);
  }
  return projection;
}

export class MemoryStore {
  private file?: string;
  private handle?: FileHandle;
  private scope?: FileScope;
  private state: 'created' | 'opening' | 'open' | 'closing' | 'closed' = 'created';
  private opening?: Promise<void>;
  private closing?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly namespace: string,
  ) {}

  open(signal: AbortSignal): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed')
      return Promise.reject(new ArcherError('CONFLICT', 'Memory resource cannot reopen.'));
    if (this.opening) return this.opening;
    if (this.state !== 'created')
      return Promise.reject(new ArcherError('CONFLICT', 'Memory resource cannot reopen.'));
    this.state = 'opening';
    this.opening = (async () => {
      checkSignal(signal);
      await mkdir(this.directory, { recursive: true });
      const directory = await realpath(this.directory);
      checkSignal(signal);
      const file = join(
        directory,
        createHash('sha256').update(this.namespace).digest('hex') + '.jsonl',
      );
      this.file = file;
      let scope = files.get(file);
      if (!scope) {
        scope = {
          tail: Promise.resolve(),
          refs: 0,
          writeUnknown: false,
          projectionDirty: true,
        };
        files.set(file, scope);
      }
      scope.refs++;
      this.scope = scope;
      await serial(scope, async () => {
        checkSignal(signal);
        this.handle = await open(file, constants.O_RDWR | constants.O_CREAT);
        if (!scope.projection || scope.projectionDirty) {
          scope.projection = replayProjection(await readFile(file, 'utf8'));
          scope.projectionDirty = false;
        }
        // 重开时先同步已观察到的完整前缀，再允许幂等写入返回确认结果。
        await this.handle.sync();
        await syncDirectory(directory);
        checkSignal(signal);
        this.state = 'open';
      });
    })();
    return this.opening;
  }

  private access<T>(
    operation: (scope: FileScope, handle: FileHandle, file: string) => Promise<T>,
  ): Promise<T> {
    const scope = this.scope,
      handle = this.handle,
      file = this.file;
    if (this.state !== 'open' || !scope || !handle || !file)
      return Promise.reject(
        new OperationRejected('Memory resource is not open.', 'CAPABILITY_UNAVAILABLE'),
      );
    return serial(scope, async () => {
      if (this.state !== 'open')
        throw new OperationRejected('Memory resource is closing.', 'CAPABILITY_UNAVAILABLE');
      return operation(scope, handle, file);
    });
  }

  /** 若此前内存投影更新失败或写入状态未知，则从已落盘完整前缀重建观察视图，绝不补写事件。 */
  private async ensureProjection(scope: FileScope, file: string): Promise<StoreProjection> {
    if (scope.writeUnknown || !scope.projection || scope.projectionDirty) {
      scope.projection = replayProjection(await readFile(file, 'utf8'));
      scope.projectionDirty = false;
    }
    return scope.projection;
  }

  private async commitEvent(
    scope: FileScope,
    handle: FileHandle,
    file: string,
    projection: StoreProjection,
    event: MemoryEvent,
  ): Promise<MemoryTrace> {
    const serialized = JSON.stringify(event) + '\n';
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > 65_536) {
      throw new OperationRejected('Memory record exceeds 64 KiB.', 'INVALID_ARGUMENT');
    }
    // 先修复末尾不完整残尾再写入并同步；此窗口内异常只能报告 COMMIT_UNKNOWN。
    try {
      const stat = await handle.stat();
      if (stat.size !== projection.validBytes) {
        await handle.truncate(projection.validBytes);
      }
      await writeAllAt(handle, Buffer.from(serialized, 'utf8'), projection.validBytes);
      await handle.sync();
      await syncDirectory(dirname(file));
    } catch (error) {
      scope.writeUnknown = true;
      throw new ArcherError('COMMIT_UNKNOWN', 'Memory write result is unknown.', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    // 持久化已确认成功后才更新内存投影；若投影异常则标记脏状态，下次从日志重建。
    try {
      const snapshot = applyEvent(projection, event, false);
      projection.validBytes += serializedBytes;
      return snapshot;
    } catch (error) {
      scope.projectionDirty = true;
      throw error;
    }
  }

  traces(signal?: AbortSignal): Promise<MemoryTrace[]> {
    return this.access(async (scope, _handle, file) => {
      checkSignal(signal);
      const projection = await this.ensureProjection(scope, file);
      checkSignal(signal);
      return [...projection.tracesById.values()].map(cloneTrace);
    });
  }

  get(id: string, signal?: AbortSignal): Promise<MemoryTrace | null> {
    return this.access(async (scope, _handle, file) => {
      checkSignal(signal);
      const projection = await this.ensureProjection(scope, file);
      const trace = projection.tracesById.get(id);
      checkSignal(signal);
      return trace ? cloneTrace(trace) : null;
    });
  }

  recall(
    query: string,
    limit: number,
    filter: RecallFilter = {},
    options: { recordStats?: boolean } = {},
    signal?: AbortSignal,
  ) {
    return this.access(async (scope, _handle, file) => {
      checkSignal(signal);
      const projection = await this.ensureProjection(scope, file);
      const result = recallIndexed(projection.documents.values(), query, limit, filter);
      if (options.recordStats && query.trim() && result.matches.length) {
        const now = Date.now();
        for (const match of result.matches) {
          const trace = projection.tracesById.get(match.id);
          if (trace) {
            trace.recallHistory = {
              count: trace.recallHistory.count + 1,
              lastRecalledAt: now,
            };
          }
        }
      }
      checkSignal(signal);
      return result;
    });
  }

  remember(
    input: MemoryRemember,
    signal?: AbortSignal,
  ): Promise<{ trace: MemoryTrace; created: boolean }> {
    return this.access(async (scope, handle, file) => {
      checkSignal(signal);
      if (scope.writeUnknown) {
        throw new ArcherError(
          'COMMIT_UNKNOWN',
          'Memory write state is unknown; close all instances and reopen before another write.',
        );
      }
      const projection = await this.ensureProjection(scope, file);
      const fingerprint = rememberFingerprint(input);

      // 幂等检查优先于业务冲突检查，保证未知写入重试返回原始确认结果。
      if (input.operationId !== undefined) {
        const receipt = projection.operations.get(input.operationId);
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) {
            throw new OperationRejected(
              'Memory operationId already exists with a different payload.',
              'CONFLICT',
            );
          }
          return { trace: cloneTrace(receipt.snapshot), created: false };
        }
      }

      const initial = projection.initialRemembers.get(input.id);
      if (initial) {
        if (initial.fingerprint !== fingerprint) {
          throw new OperationRejected(
            'Memory id already exists with a different payload.',
            'CONFLICT',
          );
        }
        return { trace: cloneTrace(initial.snapshot), created: false };
      }

      if (input.key !== undefined && projection.validByKey.has(input.key)) {
        throw new OperationRejected(
          `Memory key "${input.key}" already has a valid trace; use revise instead.`,
          'CONFLICT',
        );
      }

      checkSignal(signal);
      const event: RememberEvent = {
        seq: projection.nextSeq,
        type: 'remember',
        ...input,
        ts: Date.now(),
      };
      const trace = await this.commitEvent(scope, handle, file, projection, event);
      return { trace, created: true };
    });
  }

  revise(
    input: MemoryRevise,
    signal?: AbortSignal,
  ): Promise<{ trace: MemoryTrace; applied: boolean }> {
    return this.access(async (scope, handle, file) => {
      checkSignal(signal);
      if (scope.writeUnknown) {
        throw new ArcherError(
          'COMMIT_UNKNOWN',
          'Memory write state is unknown; close all instances and reopen before another write.',
        );
      }
      const projection = await this.ensureProjection(scope, file);
      const fingerprint = reviseFingerprint(input);

      // 幂等检查必须在 expectedVersion CAS 之前，否则重试已成功的修订会误报 CONFLICT。
      const receipt = projection.operations.get(input.operationId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) {
          throw new OperationRejected(
            'Memory operationId already exists with a different payload.',
            'CONFLICT',
          );
        }
        return { trace: cloneTrace(receipt.snapshot), applied: false };
      }

      const current = projection.tracesById.get(input.id);
      if (!current) {
        throw new OperationRejected(`Memory trace "${input.id}" does not exist.`, 'NOT_FOUND');
      }
      if (current.validity !== 'valid') {
        throw new OperationRejected(
          `Memory trace "${input.id}" is already invalidated.`,
          'CONFLICT',
        );
      }
      if (current.version !== input.expectedVersion) {
        throw new OperationRejected(
          `Memory version conflict: expected ${input.expectedVersion}, actual ${current.version}.`,
          'CONFLICT',
        );
      }
      if (input.key !== undefined && input.key !== null) {
        const owner = projection.validByKey.get(input.key);
        if (owner !== undefined && owner !== current.id) {
          throw new OperationRejected(
            `Memory key "${input.key}" already has a valid trace.`,
            'CONFLICT',
          );
        }
      }

      checkSignal(signal);
      const event: ReviseEvent = {
        seq: projection.nextSeq,
        type: 'revise',
        ...input,
        ts: Date.now(),
      };
      const trace = await this.commitEvent(scope, handle, file, projection, event);
      return { trace, applied: true };
    });
  }

  forget(
    input: MemoryForget,
    signal?: AbortSignal,
  ): Promise<{ trace: MemoryTrace; applied: boolean }> {
    return this.access(async (scope, handle, file) => {
      checkSignal(signal);
      if (scope.writeUnknown) {
        throw new ArcherError(
          'COMMIT_UNKNOWN',
          'Memory write state is unknown; close all instances and reopen before another write.',
        );
      }
      const projection = await this.ensureProjection(scope, file);
      const fingerprint = forgetFingerprint(input);

      const receipt = projection.operations.get(input.operationId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) {
          throw new OperationRejected(
            'Memory operationId already exists with a different payload.',
            'CONFLICT',
          );
        }
        return { trace: cloneTrace(receipt.snapshot), applied: false };
      }

      const current = projection.tracesById.get(input.id);
      if (!current) {
        throw new OperationRejected(`Memory trace "${input.id}" does not exist.`, 'NOT_FOUND');
      }
      if (current.validity !== 'valid') {
        throw new OperationRejected(
          `Memory trace "${input.id}" is already invalidated.`,
          'CONFLICT',
        );
      }
      if (current.version !== input.expectedVersion) {
        throw new OperationRejected(
          `Memory version conflict: expected ${input.expectedVersion}, actual ${current.version}.`,
          'CONFLICT',
        );
      }

      checkSignal(signal);
      const event: ForgetEvent = {
        seq: projection.nextSeq,
        type: 'forget',
        ...input,
        ts: Date.now(),
      };
      const trace = await this.commitEvent(scope, handle, file, projection, event);
      return { trace, applied: true };
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state = 'closing';
    this.closing = (async () => {
      await this.opening?.catch(() => undefined);
      this.state = 'closing';
      const scope = this.scope;
      try {
        if (scope)
          await serial(scope, async () => {
            await this.handle?.close();
          });
      } finally {
        if (scope && --scope.refs === 0 && this.file) files.delete(this.file);
        this.handle = undefined;
        this.scope = undefined;
        this.state = 'closed';
      }
    })();
    return this.closing;
  }
}
