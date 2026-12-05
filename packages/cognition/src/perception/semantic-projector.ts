import {
  COGNITIVE_SEMANTIC_CHANNELS,
  type CognitiveSemanticChannel,
  type LexiconEntry,
} from '../types.js';
import { DIRECT_LEXICON_DIM, HYBRID_TEXT_DIM } from './hybrid-text-encoder.js';

export const SEMANTIC_CHANNEL_DIM = COGNITIVE_SEMANTIC_CHANNELS.length;

export interface SemanticProjectorWeights {
  w1: Float32Array; // [768 * 12]
  b1: Float32Array; // [12]
  w2: Float32Array; // [12 * 12]
  b2: Float32Array; // [12]
}

export interface SemanticProjectionResult {
  vector: Float32Array;
  activeChannels: CognitiveSemanticChannel[];
  mode: 'mlp' | 'lexicon-fallback';
}

/**
 * L2 语义投影器（768 -> 12 -> 12）：
 * - 当加载了预训练冻结权重时执行两层 MLP 前向推理；
 * - 无权重时自动降级为确定性词典通道聚合（lexicon-fallback），保证冷启动可用。
 */
export class SemanticProjector {
  private readonly channelIndex = new Map<CognitiveSemanticChannel, number>(
    COGNITIVE_SEMANTIC_CHANNELS.map((channel, index) => [channel, index]),
  );
  private readonly slotChannels: Array<Array<{ index: number; polarity: number }>>;
  private readonly weights?: SemanticProjectorWeights;

  constructor(lexicon: LexiconEntry[] = [], weights?: SemanticProjectorWeights) {
    this.weights = weights;
    this.slotChannels = Array.from({ length: DIRECT_LEXICON_DIM }, () => []);
    for (const entry of lexicon) {
      const index = this.channelIndex.get(entry.channel);
      if (index === undefined) {
        continue;
      }
      const slot = Math.abs(entry.slot) % DIRECT_LEXICON_DIM;
      this.slotChannels[slot].push({
        index,
        polarity: entry.polarity ?? 1,
      });
    }
  }

  project(hybridVector: Float32Array): SemanticProjectionResult {
    if (hybridVector.length !== HYBRID_TEXT_DIM) {
      throw new Error(
        `Expected ${HYBRID_TEXT_DIM}-dim hybrid text vector, got ${hybridVector.length}`,
      );
    }

    const output = new Float32Array(SEMANTIC_CHANNEL_DIM);
    let mode: 'mlp' | 'lexicon-fallback' = 'lexicon-fallback';

    if (this.weights) {
      mode = 'mlp';
      const hidden = new Float32Array(SEMANTIC_CHANNEL_DIM);
      for (let h = 0; h < SEMANTIC_CHANNEL_DIM; h += 1) {
        let sum = this.weights.b1[h];
        const offset = h * HYBRID_TEXT_DIM;
        for (let i = 0; i < HYBRID_TEXT_DIM; i += 1) {
          sum += hybridVector[i] * this.weights.w1[offset + i];
        }
        hidden[h] = sum > 0 ? sum : 0;
      }
      for (let o = 0; o < SEMANTIC_CHANNEL_DIM; o += 1) {
        let sum = this.weights.b2[o];
        const offset = o * SEMANTIC_CHANNEL_DIM;
        for (let h = 0; h < SEMANTIC_CHANNEL_DIM; h += 1) {
          sum += hidden[h] * this.weights.w2[offset + h];
        }
        output[o] = Math.tanh(sum);
      }
    } else {
      for (let slot = 0; slot < DIRECT_LEXICON_DIM; slot += 1) {
        const value = hybridVector[slot];
        if (value === 0) {
          continue;
        }
        for (const binding of this.slotChannels[slot]) {
          output[binding.index] += value * binding.polarity;
        }
      }
      for (let i = 0; i < SEMANTIC_CHANNEL_DIM; i += 1) {
        output[i] = Math.tanh(output[i]);
      }
    }

    const activeChannels: CognitiveSemanticChannel[] = [];
    for (let i = 0; i < SEMANTIC_CHANNEL_DIM; i += 1) {
      if (Math.abs(output[i]) >= 0.25) {
        activeChannels.push(COGNITIVE_SEMANTIC_CHANNELS[i]);
      }
    }

    return { vector: output, activeChannels, mode };
  }
}
