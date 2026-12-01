/**
 * 磁盘编码只复用模型输入的内容，不改变 AgentEvent 或推理端口的公开契约。
 * 内容和引用与事件同批追加；索引只保存字节位置，不能成为第二份事实源。
 */
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { ArcherError } from '@archer/contracts';

const FORMAT = 'archer-journal/1';
interface ValueLocation {
  offset: number;
  bytes: number;
}
export type ContentIndex = Map<string, ValueLocation>;

function corrupt(message: string): never {
  throw new ArcherError('EVENT_LOG_CORRUPT', `Agent 日志内容引用无效：${message}`);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function digest(json: string): string {
  return createHash('sha256').update(json).digest('hex');
}

/** 只处理协议中明确的内容位置，工具参数或用户正文中的相似对象永远不是引用。 */
function mapValues(event: unknown, map: (value: unknown) => unknown): unknown {
  const envelope = record(event);
  const fact = record(envelope?.fact);
  const entry = record(fact?.event);
  const data = record(entry?.data);
  if (!envelope || !fact || !entry || !data) return event;
  let next = data;
  if (entry.type === 'message.appended' && 'message' in data) {
    next = { ...data, message: map(data.message) };
  } else {
    const key = entry.type === 'effect.created' ? 'effect' : 'request';
    const infer = record(data[key]);
    if (
      (entry.type !== 'effect.created' && entry.type !== 'inference.requested') ||
      infer?.type !== 'INFER'
    ) {
      return event;
    }
    const input = { ...infer };
    if (Array.isArray(input.messages)) input.messages = input.messages.map(map);
    for (const field of ['tools', 'config', 'preparations']) {
      if (input[field] !== undefined) input[field] = map(input[field]);
    }
    next = { ...data, [key]: input };
  }
  return { ...envelope, fact: { ...fact, event: { ...entry, data: next } } };
}

/** 一次读取中的共享值避免把数百份相同历史重新展开成独立对象。 */
export class JournalDecoder {
  private readonly values = new Map<string, unknown>();
  private readonly validated = new Map<string, unknown>();

  constructor(
    private readonly handle: FileHandle,
    readonly index: ContentIndex,
  ) {}

  async decode(line: string, offset: number): Promise<unknown[]> {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      corrupt('无法解析 JSON 行');
    }
    // 原始事件数组也是事实批次；读取它不改写磁盘，也不补造内容来源。
    if (Array.isArray(raw)) return raw;
    const batch = record(raw);
    if (batch?.format !== FORMAT || !Array.isArray(batch.values) || !Array.isArray(batch.events)) {
      corrupt('未知批次格式');
    }
    // 字节索引基于规范编码；拒绝非规范包，避免从错误偏移解释内容。
    if (Object.keys(batch).join(',') !== 'format,values,events' || JSON.stringify(batch) !== line)
      corrupt('内容批次不是规范 JSON 编码');
    let position = offset + Buffer.byteLength(`{"format":"${FORMAT}","values":[`);
    const additions: ContentIndex = new Map();
    for (const item of batch.values) {
      const value = record(item);
      if (typeof value?.hash !== 'string' || typeof value.json !== 'string') {
        corrupt('内容声明缺少摘要或正文');
      }
      if (digest(value.json) !== value.hash) corrupt('内容摘要不匹配');
      if (this.index.has(value.hash) || additions.has(value.hash)) corrupt('内容重复声明');
      let decoded: unknown;
      try {
        decoded = JSON.parse(value.json);
      } catch {
        corrupt('内容正文不是 JSON');
      }
      const prefix = `{"hash":${JSON.stringify(value.hash)},"json":`;
      if (JSON.stringify(item) !== `${prefix}${JSON.stringify(value.json)}}`) {
        corrupt('内容声明结构无效');
      }
      additions.set(value.hash, {
        offset: position + Buffer.byteLength(prefix),
        bytes: Buffer.byteLength(JSON.stringify(value.json)),
      });
      this.values.set(value.hash, decoded);
      position += Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    for (const [hash, location] of additions) this.index.set(hash, location);
    const hashes = new Set<string>();
    const reference = (token: unknown) => {
      const ref = record(token);
      if (!ref || Object.keys(ref).length !== 1 || typeof ref.ref !== 'string') {
        corrupt('内容位置必须使用显式引用');
      }
      if (!this.index.has(ref.ref)) corrupt('内容引用缺失或指向未来批次');
      hashes.add(ref.ref);
      return ref.ref;
    };
    for (const event of batch.events) mapValues(event, reference);
    for (const hash of hashes) {
      if (this.values.has(hash)) continue;
      const location = this.index.get(hash)!;
      const buffer = Buffer.alloc(location.bytes);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await this.handle.read(
          buffer,
          read,
          buffer.length - read,
          location.offset + read,
        );
        if (bytesRead === 0) corrupt('引用正文被截断');
        read += bytesRead;
      }
      let json: unknown;
      try {
        json = JSON.parse(buffer.toString('utf8'));
      } catch {
        corrupt('引用正文无法解析');
      }
      if (typeof json !== 'string' || digest(json) !== hash) corrupt('引用正文摘要不匹配');
      try {
        this.values.set(hash, JSON.parse(json));
      } catch {
        corrupt('引用正文不是 JSON');
      }
    }
    return batch.events.map((event) =>
      mapValues(event, (token) => this.values.get(reference(token))),
    );
  }

  /** Schema 校验后再共享规范值，不能通过引用绕过协议校验或保留未知字段。 */
  share<T>(event: T): T {
    return mapValues(event, (value) => {
      const hash = digest(JSON.stringify(value));
      if (this.validated.has(hash)) return this.validated.get(hash);
      this.validated.set(hash, value);
      return value;
    }) as T;
  }
}

export function encodeBatch(
  events: readonly unknown[],
  index: ContentIndex,
  offset: number,
): { payload: Buffer; additions: ContentIndex } {
  const values = new Map<string, string>();
  const encoded = events.map((event) =>
    mapValues(event, (value) => {
      const json = JSON.stringify(value);
      const hash = digest(json);
      if (!index.has(hash)) values.set(hash, json);
      return { ref: hash };
    }),
  );
  // 没有可复用内容的普通事件保留直接数组形式，避免无意义的编码包裹。
  if (values.size === 0 && JSON.stringify(encoded) === JSON.stringify(events)) {
    return { payload: Buffer.from(`${JSON.stringify(events)}\n`), additions: new Map() };
  }
  const parts = [`{"format":"${FORMAT}","values":[`];
  let position = offset + Buffer.byteLength(parts[0]!);
  const additions: ContentIndex = new Map();
  for (const [hash, json] of values) {
    if (additions.size > 0) {
      parts.push(',');
      position += 1;
    }
    const prefix = `{"hash":${JSON.stringify(hash)},"json":`;
    const literal = JSON.stringify(json);
    additions.set(hash, {
      offset: position + Buffer.byteLength(prefix),
      bytes: Buffer.byteLength(literal),
    });
    const entry = `${prefix}${literal}}`;
    parts.push(entry);
    position += Buffer.byteLength(entry);
  }
  parts.push(`],"events":${JSON.stringify(encoded)}}\n`);
  return {
    payload: Buffer.from(parts.join('')),
    additions,
  };
}
