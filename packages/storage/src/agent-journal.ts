/**
 * Archer Harness — AgentJournal 实现
 *
 * 每个 Agent 一个 append-only JSONL 日志；事件与内容引用按完整批次占一行。
 * 写入方负责 id / seq / turnSeq / ts，expectedSeq 提供 CAS 基线。
 */

import { constants } from 'node:fs';
import { mkdir, open, readdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type {
  AgentAppendInput,
  AgentDraft,
  AgentEvent,
  AgentJournal,
  ErrorData,
} from '@archer/contracts';
import { AgentEventSchema, ArcherError } from '@archer/contracts';
import { encodeBatch, JournalDecoder, type ContentIndex } from './journal-codec.js';

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function assertAgentId(agentId: string): void {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new ArcherError('INVALID_ARGUMENT', `非法的 Agent ID：${agentId}`);
  }
}

function corrupt(message: string): never {
  throw new ArcherError('EVENT_LOG_CORRUPT', message);
}

type TurnSeqMap = Map<string, number>;

function assignDrafts(
  agentId: string,
  drafts: readonly AgentDraft[],
  expectedSeq: number,
  lastTs: number,
  turnSeq: TurnSeqMap,
  now: number,
): AgentEvent[] {
  let seq = expectedSeq;
  let ts = lastTs;
  return drafts.map((draft) => {
    seq += 1;
    ts = Math.max(now, ts);
    const base = {
      id: `${agentId}:${seq}`,
      agentId,
      seq,
      ts,
    };
    if (draft.scope === 'agent') {
      return { ...base, fact: draft };
    }
    const next = (turnSeq.get(draft.turnId) ?? 0) + 1;
    turnSeq.set(draft.turnId, next);
    return {
      ...base,
      fact: {
        scope: 'turn',
        turnId: draft.turnId,
        turnSeq: next,
        event: draft.event,
      },
    };
  });
}

interface SequenceState {
  lines: number;
  seq: number;
  ts: number;
  turnSeq: TurnSeqMap;
}

/**
 * 按字节块读取，只有遇到换行才解码单个批次；整份日志永远不转为字符串。
 * 已确认前缀仍逐字节摘要，增量内容仍逐事件校验，未完成尾行不进入事实。
 */
async function scanJournal(
  handle: FileHandle,
  agentId: string,
  base?: ConfirmedTail,
  afterSeq = 0,
) {
  const events: AgentEvent[] = [];
  const turnSeq: TurnSeqMap = new Map();
  const index: ContentIndex = new Map(base?.index);
  const decoder = new JournalDecoder(handle, index);
  const hash = createHash('sha256');
  let seq = base?.seq ?? 0;
  let ts = base?.ts ?? 0;
  let lines = base?.lines ?? 0;
  let position = 0;
  const prefixBytes = base?.bytes ?? 0;
  const buffer = Buffer.alloc(64 * 1024);
  while (position < prefixBytes) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, prefixBytes - position),
      position,
    );
    if (bytesRead === 0) corrupt('Agent 日志已确认的历史被截断');
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (base && hash.copy().digest('hex') !== base.digest) {
    corrupt('Agent 日志已确认的历史内容发生变化');
  }
  let completeBytes = position;
  let pending: Buffer[] = [];
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    let start = 0;
    for (
      let end = buffer.indexOf(10, start);
      end >= 0 && end < bytesRead;
      end = buffer.indexOf(10, start)
    ) {
      pending.push(Buffer.from(buffer.subarray(start, end + 1)));
      const lineBytes = Buffer.concat(pending);
      pending = [];
      hash.update(lineBytes);
      const offset = completeBytes;
      completeBytes += lineBytes.length;
      lines += 1;
      const line = lineBytes.subarray(0, -1).toString('utf8');
      start = end + 1;
      if (line.trim().length === 0) continue;
      let batch: unknown[];
      try {
        batch = await decoder.decode(line, offset);
      } catch (error) {
        corrupt(
          `Agent 日志损坏：第 ${lines} 行 ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (batch.length === 0) corrupt(`Agent 日志损坏：第 ${lines} 行必须是非空事件批次`);
      for (const rawEvent of batch) {
        const parsed = AgentEventSchema.safeParse(rawEvent);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ');
          corrupt(`Agent 日志损坏：第 ${lines} 行不符合 Agent 事件协议（${issues}）`);
        }
        const event = decoder.share(parsed.data);
        if (event.agentId !== agentId) corrupt('Agent 日志损坏：agentId 不匹配');
        if (event.seq !== seq + 1) corrupt('Agent 日志损坏：Agent 序号不连续');
        if (event.id !== `${agentId}:${event.seq}`) corrupt('Agent 日志损坏：事件 id 非法');
        if (event.ts < ts) corrupt('Agent 日志损坏：时间戳倒退');
        if (event.fact.scope === 'turn') {
          const next =
            (turnSeq.get(event.fact.turnId) ?? base?.turnSeq.get(event.fact.turnId) ?? 0) + 1;
          if (event.fact.turnSeq !== next) corrupt('Agent 日志损坏：Turn 序号不连续');
          turnSeq.set(event.fact.turnId, next);
        }
        seq = event.seq;
        ts = event.ts;
        if (seq > afterSeq) events.push(event);
      }
    }
    if (start < bytesRead) pending.push(Buffer.from(buffer.subarray(start, bytesRead)));
    position += bytesRead;
  }
  return { events, seq, ts, lines, turnSeq, index, hash, completeBytes, bytes: position };
}

function dataOf(error: unknown): ErrorData {
  if (error instanceof ArcherError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    code: 'INTERNAL',
    message: error instanceof Error ? error.message : String(error),
  };
}

/** 内存实现；用于测试与临时运行 */
export class MemoryAgentJournal implements AgentJournal {
  private readonly logs = new Map<string, AgentEvent[]>();
  private readonly locks = new Map<string, Promise<unknown>>();

  private async withLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(agentId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const guard = next.catch(() => undefined);
    this.locks.set(agentId, guard);
    try {
      return await next;
    } finally {
      if (this.locks.get(agentId) === guard) this.locks.delete(agentId);
    }
  }

  async ids(): Promise<readonly string[]> {
    return [...this.logs.keys()].sort();
  }

  async read(agentId: string, afterSeq = 0): Promise<readonly AgentEvent[]> {
    assertAgentId(agentId);
    return (this.logs.get(agentId) ?? [])
      .filter((event) => event.seq > afterSeq)
      .map((event) => structuredClone(event));
  }

  async append(input: AgentAppendInput): Promise<readonly AgentEvent[]> {
    assertAgentId(input.agentId);
    if (input.drafts.length === 0) {
      throw new ArcherError('INVALID_ARGUMENT', '事件批次不能为空');
    }
    return this.withLock(input.agentId, async () => {
      const log = this.logs.get(input.agentId) ?? [];
      const last = log.at(-1);
      if ((last?.seq ?? 0) !== input.expectedSeq) {
        throw new ArcherError('CONFLICT', 'Agent 日志基线已变化', {
          expectedSeq: input.expectedSeq,
          actualSeq: last?.seq ?? 0,
        });
      }
      const turnSeq: TurnSeqMap = new Map();
      for (const event of log) {
        if (event.fact.scope === 'turn') {
          turnSeq.set(event.fact.turnId, event.fact.turnSeq);
        }
      }
      const committed = assignDrafts(
        input.agentId,
        input.drafts,
        input.expectedSeq,
        last?.ts ?? 0,
        turnSeq,
        Date.now(),
      );
      log.push(...committed.map((event) => structuredClone(event)));
      this.logs.set(input.agentId, log);
      return committed;
    });
  }
}

interface ConfirmedTail extends SequenceState {
  index: ContentIndex;
  bytes: number;
  digest: string;
  dev: bigint;
  ino: bigint;
}

const UNSUPPORTED_DIR_SYNC_CODES = new Set(['EPERM', 'ENOTSUP', 'EINVAL', 'EISDIR']);

/**
 * 尝试对目录句柄执行 fsync 以落盘目录项变更。
 * Windows 等平台或部分文件系统不支持打开目录或对目录句柄 fsync（常见 EPERM / ENOTSUP / EINVAL / EISDIR），
 * 此时跳过目录同步，避免把平台限制误判为提交失败（COMMIT_UNKNOWN）；其余 I/O 错误仍继续抛出。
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

/** 时间戳只是读取期间变化的附加检测，不能代替历史前缀的内容验证。 */
function sameFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/** JSONL 实现；内容摘要只复用已经校验的序号状态，不代替完整恢复。 */
export class JsonlAgentJournal implements AgentJournal {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly failedAgents = new Map<string, ErrorData>();
  private readonly tails = new Map<string, ConfirmedTail>();
  private readonly invalidAgents = new Map<string, ErrorData>();

  constructor(private readonly directory: string) {}

  private fileFor(agentId: string): string {
    assertAgentId(agentId);
    return path.join(this.directory, `${agentId}.jsonl`);
  }

  private async withLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(agentId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const guard = next.catch(() => undefined);
    this.locks.set(agentId, guard);
    try {
      return await next;
    } finally {
      if (this.locks.get(agentId) === guard) this.locks.delete(agentId);
    }
  }

  async ids(): Promise<readonly string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return entries
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => name.slice(0, -'.jsonl'.length))
      .filter((agentId) => AGENT_ID_PATTERN.test(agentId))
      .sort();
  }

  async read(agentId: string, afterSeq = 0): Promise<readonly AgentEvent[]> {
    let handle: FileHandle;
    try {
      handle = await open(this.fileFor(agentId), 'r');
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const before = await handle.stat({ bigint: true });
      // 恢复不使用追加缓存，不修复原文件，也不自动解除未知提交隔离。
      const parsed = await scanJournal(handle, agentId, undefined, afterSeq);
      const after = await handle.stat({ bigint: true });
      const published = await stat(this.fileFor(agentId), { bigint: true });
      if (
        !sameFileVersion(before, after) ||
        !sameFileVersion(after, published) ||
        BigInt(parsed.bytes) !== before.size
      ) {
        corrupt('Agent 日志在读取期间发生变化');
      }
      return parsed.events;
    } finally {
      await handle.close();
    }
  }

  async append(input: AgentAppendInput): Promise<readonly AgentEvent[]> {
    assertAgentId(input.agentId);
    if (input.drafts.length === 0) {
      throw new ArcherError('INVALID_ARGUMENT', '事件批次不能为空');
    }
    return this.withLock(input.agentId, () => this.appendLocked(input));
  }

  private async appendLocked(input: AgentAppendInput): Promise<readonly AgentEvent[]> {
    const agentId = input.agentId;
    if (this.failedAgents.has(agentId)) {
      throw new ArcherError('COMMIT_UNKNOWN', '上一次提交结果未知，必须重新打开事件日志', {
        agentId,
      });
    }
    const invalid = this.invalidAgents.get(agentId);
    if (invalid) throw new ArcherError('EVENT_LOG_CORRUPT', invalid.message, { agentId });
    const file = this.fileFor(agentId);
    const lockFile = `${file}.lock`;
    await mkdir(this.directory, { recursive: true });
    let writer: FileHandle;
    try {
      // 独占创建保护所有遵守此协议的进程。绝不按时间或 PID 自动抢占遗留锁。
      writer = await open(lockFile, 'wx');
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ArcherError('CONFLICT', 'Journal 正在提交或存在未处理的提交锁', {
          agentId,
          lockFile,
          reason: 'journal_writer_lock',
        });
      }
      throw error;
    }
    let handle: FileHandle | undefined;
    let writerClosed = false;
    let released = false;
    let writeStarted = false;
    let ownership: BigIntStats | undefined;
    try {
      ownership = await writer.stat({ bigint: true });
      await writer.writeFile(`${JSON.stringify({ pid: process.pid })}\n`, 'utf-8');
      handle = await open(file, constants.O_RDWR | constants.O_CREAT);
      const before = await handle.stat({ bigint: true });
      const cached = this.tails.get(agentId);
      if (
        cached &&
        (cached.dev !== before.dev ||
          cached.ino !== before.ino ||
          before.size < BigInt(cached.bytes))
      ) {
        corrupt('Agent 日志已被替换或截断，必须重新打开并完整恢复');
      }
      const parsed = await scanJournal(handle, agentId, cached);
      const afterRead = await handle.stat({ bigint: true });
      if (!sameFileVersion(before, afterRead) || BigInt(parsed.bytes) !== before.size) {
        corrupt('Agent 日志在读取期间发生变化');
      }
      const { events, seq, hash, completeBytes } = parsed;
      const last = events.at(-1);
      if (seq !== input.expectedSeq) {
        throw new ArcherError('CONFLICT', 'Agent 日志基线已变化', {
          expectedSeq: input.expectedSeq,
          actualSeq: seq,
        });
      }
      // 仅为新增事实及本批草稿建立序号覆盖层，失败前不修改已确认的 Turn 状态。
      const changedTurns: TurnSeqMap = new Map();
      for (const event of events) {
        if (event.fact.scope === 'turn') changedTurns.set(event.fact.turnId, event.fact.turnSeq);
      }
      for (const draft of input.drafts) {
        if (draft.scope === 'turn' && !changedTurns.has(draft.turnId)) {
          changedTurns.set(draft.turnId, cached?.turnSeq.get(draft.turnId) ?? 0);
        }
      }
      const committed = assignDrafts(
        agentId,
        input.drafts,
        seq,
        last?.ts ?? cached?.ts ?? 0,
        changedTurns,
        Date.now(),
      );
      // 新事实同样必须能通过恢复协议，非法草稿在任何截断或追加之前拒绝。
      for (const event of committed) {
        if (!AgentEventSchema.safeParse(event).success) {
          throw new ArcherError('INVALID_ARGUMENT', '事件草稿不符合 Agent 事件协议');
        }
      }
      const { payload, additions } = encodeBatch(committed, parsed.index, completeBytes);
      const digest = hash.update(payload).digest('hex');
      const current = await stat(file, { bigint: true });
      const currentLock = await stat(lockFile, { bigint: true });
      if (
        !sameFileVersion(before, current) ||
        currentLock.dev !== ownership.dev ||
        currentLock.ino !== ownership.ino
      ) {
        corrupt('Agent 日志或提交锁在提交前发生变化');
      }
      // 完整批次先全部校验，再修复未完成尾行；损坏的完整历史不能被修复动作掩盖。
      writeStarted = true;
      if (completeBytes !== parsed.bytes) await handle.truncate(completeBytes);
      await writeAllAt(handle, payload, completeBytes);
      await handle.sync();
      await syncDirectory(this.directory);
      const confirmed = await handle.stat({ bigint: true });
      const published = await stat(file, { bigint: true });
      if (
        !sameFileVersion(confirmed, published) ||
        confirmed.dev !== before.dev ||
        confirmed.ino !== before.ino ||
        confirmed.size !== BigInt(completeBytes + payload.length)
      ) {
        throw new Error('Agent 日志在提交期间发生变化');
      }
      await handle.close();
      handle = undefined;
      const finalLock = await stat(lockFile, { bigint: true });
      if (finalLock.dev !== ownership.dev || finalLock.ino !== ownership.ino)
        throw new Error('Journal 提交锁已变化');
      await writer.close();
      writerClosed = true;
      await unlink(lockFile);
      released = true;
      // 写入、双重同步、句柄关闭及解锁全部确认后，才推进摘要与序号缓存。
      const turnSeq = cached?.turnSeq ?? new Map<string, number>();
      for (const [turnId, value] of changedTurns) turnSeq.set(turnId, value);
      for (const [key, location] of additions) parsed.index.set(key, location);
      this.tails.set(agentId, {
        index: parsed.index,
        bytes: completeBytes + payload.length,
        digest,
        dev: confirmed.dev,
        ino: confirmed.ino,
        lines: parsed.lines + 1,
        seq: committed.at(-1)!.seq,
        ts: committed.at(-1)!.ts,
        turnSeq,
      });
      return committed;
    } catch (error: unknown) {
      if (error instanceof ArcherError && error.code === 'EVENT_LOG_CORRUPT') {
        this.invalidAgents.set(agentId, dataOf(error));
        this.tails.delete(agentId);
      }
      if (writeStarted) {
        // 可能已经落盘的写入不推进确认缓存，也不自动重试；遗留锁要求显式恢复处理。
        this.tails.delete(agentId);
        this.failedAgents.set(agentId, dataOf(error));
        throw new ArcherError('COMMIT_UNKNOWN', 'Agent 日志提交结果未知', { agentId });
      }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
      if (!writerClosed) await writer.close().catch(() => {});
      // 尚未开始写入时可以释放本次占有；未知提交和异常退出不能自动解锁。
      if (!writeStarted && !released && ownership) {
        const remaining = await stat(lockFile, { bigint: true }).catch(() => undefined);
        if (remaining?.dev === ownership.dev && remaining.ino === ownership.ino) {
          await unlink(lockFile).catch(() => {});
        }
      }
    }
  }
}
