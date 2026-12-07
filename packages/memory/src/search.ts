/** 确定性标准 BM25 检索与预分词索引；支持认知类型、标签、有效性、时间衰减及淡化权重控制。 */
import type { MemoryKind, MemoryMatch, MemoryTrace } from './types.js';

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const FADED_WEIGHT = 0.5;
const EPISODIC_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_EPISODIC_STRENGTH = 0.2;

export interface RecallFilter {
  kind?: MemoryKind;
  tags?: readonly string[];
  includeInvalidated?: boolean;
  includeFaded?: boolean;
}

export interface IndexedDocument {
  trace: MemoryTrace;
  termFreq: Map<string, number>;
  length: number;
}

/**
 * 纯函数计算记忆当前强度（Strength ∈ [MIN_EPISODIC_STRENGTH, 1]）：
 * - pinned 记忆与长期知识（semantic / procedural）不随时间自然衰减，恒为 1；
 * - 仅 episodic 随距最近更新（updatedAt）的流逝时间按半衰期平滑衰减，并保留正下界避免被永久淘汰；
 * - 不使用 recallHistory.count 强化记忆。
 */
export function computeMemoryStrength(trace: MemoryTrace, now: number): number {
  if (trace.pinned || trace.kind !== 'episodic') return 1;
  const ageMs = Math.max(0, now - trace.updatedAt);
  if (ageMs === 0) return 1;
  const decayed = Math.pow(0.5, ageMs / EPISODIC_HALF_LIFE_MS);
  return MIN_EPISODIC_STRENGTH + (1 - MIN_EPISODIC_STRENGTH) * decayed;
}

/**
 * 计算显式保留状态权重（Retention）：
 * - active 为 1；faded 为 FADED_WEIGHT（0.5），仅在此处乘一次，避免重复降权。
 */
export function retentionWeight(trace: MemoryTrace): number {
  return trace.retention === 'faded' ? FADED_WEIGHT : 1;
}

/** 将文本切分为小写 NFKC 词元，并为连续中日韩文字补充相邻双字词。 */
export function tokenizeText(text: string): string[] {
  const words =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const word of words) {
    tokens.push(word);
    for (const run of word.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
    ) ?? []) {
      const chars = [...run];
      for (let index = 0; index + 1 < chars.length; index++) {
        tokens.push(chars[index] + chars[index + 1]);
      }
    }
  }
  return tokens;
}

/** 查询词去重并截断上限，防止超长输入导致无界计算。 */
function queryTermsOf(query: string): string[] {
  return [...new Set(tokenizeText(query))].slice(0, 64);
}

/** 为单条记忆痕迹构建内存分词统计，避免每次回忆重复切词。 */
export function buildIndexedDocument(trace: MemoryTrace): IndexedDocument {
  const parts = [trace.content, ...trace.tags];
  if (trace.key) parts.push(trace.key);
  if (trace.context) parts.push(trace.context);
  const tokens = tokenizeText(parts.join(' '));
  const termFreq = new Map<string, number>();
  for (const token of tokens) {
    termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
  }
  return { trace, termFreq, length: tokens.length };
}

function matchesFilter(trace: MemoryTrace, filter: RecallFilter): boolean {
  if (!filter.includeInvalidated && trace.validity !== 'valid') return false;
  if (filter.includeFaded === false && trace.retention === 'faded') return false;
  if (filter.kind && trace.kind !== filter.kind) return false;
  if (filter.tags?.length) {
    const entryTags = new Set(trace.tags.map((tag) => tag.normalize('NFKC').toLowerCase()));
    for (const required of filter.tags) {
      if (!entryTags.has(required.normalize('NFKC').toLowerCase())) return false;
    }
  }
  return true;
}

/** 基于预分词缓存执行标准 BM25 回忆（Score = Relevance × Strength × Retention）并生成有界摘要片段。 */
export function recallIndexed(
  documents: Iterable<IndexedDocument>,
  query: string,
  limit: number,
  filter: RecallFilter = {},
  now = Date.now(),
) {
  const candidates: IndexedDocument[] = [];
  for (const doc of documents) {
    if (matchesFilter(doc.trace, filter)) candidates.push(doc);
  }

  const trimmed = query.trim();
  const terms = queryTermsOf(query);
  let ranked: Array<{ trace: MemoryTrace; score: number }>;

  if (!trimmed) {
    ranked = candidates
      .map((doc) => ({ trace: doc.trace, score: 0 }))
      .sort((a, b) => {
        if (a.trace.retention !== b.trace.retention) {
          return a.trace.retention === 'active' ? -1 : 1;
        }
        return b.trace.updatedAt - a.trace.updatedAt || b.trace.seq - a.trace.seq;
      });
  } else if (terms.length === 0 || candidates.length === 0) {
    ranked = [];
  } else {
    const docCount = candidates.length;
    const avgdl =
      candidates.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docCount);
    const df = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const doc of candidates) {
        if (doc.termFreq.has(term)) count++;
      }
      if (count > 0) df.set(term, count);
    }

    ranked = candidates
      .map((doc) => {
        let relevance = 0;
        for (const term of terms) {
          const termDf = df.get(term);
          if (!termDf) continue;
          const tf = doc.termFreq.get(term) ?? 0;
          if (tf === 0) continue;
          const idf = Math.log(1 + (docCount - termDf + 0.5) / (termDf + 0.5));
          const norm = tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / Math.max(1, avgdl));
          relevance += idf * ((tf * (BM25_K1 + 1)) / norm);
        }
        const score = relevance * computeMemoryStrength(doc.trace, now) * retentionWeight(doc.trace);
        return { trace: doc.trace, score };
      })
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.trace.updatedAt - a.trace.updatedAt ||
          b.trace.seq - a.trace.seq,
      );
  }

  let shortened = false;
  const matches: MemoryMatch[] = ranked.slice(0, limit).map(({ trace, score }) => {
    const content = trace.content.toLowerCase();
    const indexes = terms.map((term) => content.indexOf(term)).filter((index) => index >= 0);
    const start = Math.max(0, (indexes.length ? Math.min(...indexes) : 0) - 80);
    const end = Math.min(trace.content.length, start + 512);
    const truncated = start > 0 || end < trace.content.length;
    shortened ||= truncated;
    return {
      id: trace.id,
      version: trace.version,
      kind: trace.kind,
      ...(trace.key !== undefined ? { key: trace.key } : {}),
      pinned: trace.pinned,
      validity: trace.validity,
      retention: trace.retention,
      excerpt: `${start ? '…' : ''}${trace.content.slice(start, end)}${end < trace.content.length ? '…' : ''}`,
      tags: [...trace.tags],
      origins: trace.origins.map((origin) => ({ ...origin })),
      ...(trace.context !== undefined ? { context: trace.context } : {}),
      recallHistory: { ...trace.recallHistory },
      createdAt: trace.createdAt,
      updatedAt: trace.updatedAt,
      score,
    };
  });

  return {
    query,
    matches,
    total: ranked.length,
    truncated: ranked.length > matches.length || shortened,
  };
}
