import type { CognitionTextInput, LexiconEntry } from '../types.js';

export const DIRECT_LEXICON_DIM = 256;
export const HASH_NGRAM_DIM = 512;
export const HYBRID_TEXT_DIM = DIRECT_LEXICON_DIM + HASH_NGRAM_DIM;

/**
 * 32 位 FNV-1a 哈希，用于将字符 n-gram 确定性映射到 512 维符号哈希槽位。
 */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 合并结构化文本输入为统一的小写规范化字符串。
 */
function normalizeTextInput(input?: CognitionTextInput): string {
  if (!input) {
    return '';
  }
  const parts: string[] = [];
  if (input.userText) {
    parts.push(input.userText);
  }
  if (input.toolName) {
    parts.push(`tool:${input.toolName}`);
  }
  if (input.toolErrorText) {
    parts.push(input.toolErrorText);
  }
  return parts.join(' ').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 混合文本编码器（零分词器、中英通用）：
 * - 前 256 维为词典直连槽位，保留高信噪比意图与错误关键词；
 * - 后 512 维为带符号字符 n-gram 哈希槽位，捕捉未登录词与局部语序。
 */
export class HybridTextEncoder {
  private readonly lexicon: LexiconEntry[];

  constructor(lexicon: LexiconEntry[] = []) {
    this.lexicon = lexicon;
  }

  encode(input?: CognitionTextInput): { vector: Float32Array; matchedTokens: string[] } {
    const vector = new Float32Array(HYBRID_TEXT_DIM);
    const matchedTokens: string[] = [];
    const normalized = normalizeTextInput(input);
    if (!normalized) {
      return { vector, matchedTokens };
    }

    // 1. 词典直连槽位（0..255）
    for (const entry of this.lexicon) {
      const token = entry.token.toLowerCase();
      if (!token || !normalized.includes(token)) {
        continue;
      }
      const slot = Math.abs(entry.slot) % DIRECT_LEXICON_DIM;
      const sign = entry.polarity ?? 1;
      vector[slot] += sign;
      matchedTokens.push(entry.token);
    }

    // 2. 字符 2-gram / 3-gram 带符号哈希槽位（256..767）
    const chars = Array.from(normalized);
    for (let n = 2; n <= 3; n += 1) {
      for (let i = 0; i <= chars.length - n; i += 1) {
        const gram = chars.slice(i, i + n).join('');
        const hash = fnv1a32(gram);
        const bucket = DIRECT_LEXICON_DIM + (hash % HASH_NGRAM_DIM);
        const sign = (hash & 0x80000000) === 0 ? 1 : -1;
        vector[bucket] += sign * 0.5;
      }
    }

    // 对哈希半区做 L2 归一化，防止长文本淹没词典直连信号
    let hashNormSq = 0;
    for (let i = DIRECT_LEXICON_DIM; i < HYBRID_TEXT_DIM; i += 1) {
      hashNormSq += vector[i] * vector[i];
    }
    if (hashNormSq > 1) {
      const invNorm = 1 / Math.sqrt(hashNormSq);
      for (let i = DIRECT_LEXICON_DIM; i < HYBRID_TEXT_DIM; i += 1) {
        vector[i] *= invNorm;
      }
    }

    // 对词典直连槽位做 [-1, 1] 饱和限幅
    for (let i = 0; i < DIRECT_LEXICON_DIM; i += 1) {
      if (vector[i] > 1) {
        vector[i] = 1;
      } else if (vector[i] < -1) {
        vector[i] = -1;
      }
    }

    return { vector, matchedTokens };
  }
}
