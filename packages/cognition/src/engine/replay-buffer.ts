import type { SerializedReplayEntry } from '../types.js';

export interface ReplayItem {
  features: Float32Array;
  target: 0 | 1;
  priority: number;
}

/**
 * 惊奇度优先回放池（Surprise-Prioritized Replay Buffer）：
 * 保留高预测误差样本，防止在线学习过程中出现灾难性遗忘。
 */
export class SurpriseReplayBuffer {
  private readonly capacity: number;
  private entries: ReplayItem[] = [];

  constructor(capacity = 128) {
    this.capacity = Math.max(8, capacity);
  }

  get size(): number {
    return this.entries.length;
  }

  push(features: Float32Array, target: 0 | 1, surprise: number): void {
    const priority = Math.max(0.01, Math.min(1, Number.isFinite(surprise) ? surprise : 0.5));
    const item: ReplayItem = {
      features: new Float32Array(features),
      target,
      priority,
    };

    if (this.entries.length < this.capacity) {
      this.entries.push(item);
      return;
    }

    // 淘汰优先级最低的样本，保留高惊奇度样本
    let minIndex = 0;
    for (let i = 1; i < this.entries.length; i += 1) {
      if (this.entries[i].priority < this.entries[minIndex].priority) {
        minIndex = i;
      }
    }
    if (priority >= this.entries[minIndex].priority) {
      this.entries[minIndex] = item;
    }
  }

  /**
   * 按优先级加权无放回采样最多 batchSize 条历史样本。
   */
  sample(batchSize: number): ReplayItem[] {
    if (this.entries.length === 0 || batchSize <= 0) {
      return [];
    }
    const count = Math.min(batchSize, this.entries.length);
    const pool = this.entries.map((entry, idx) => ({
      entry,
      key: entry.priority * (0.5 + ((idx * 2654435761) % 100) / 200),
    }));
    pool.sort((a, b) => b.key - a.key);
    return pool.slice(0, count).map((item) => item.entry);
  }

  clear(): void {
    this.entries = [];
  }

  serialize(): SerializedReplayEntry[] {
    return this.entries.map((item) => ({
      features: Array.from(item.features),
      target: item.target,
      priority: item.priority,
    }));
  }

  restore(entries: SerializedReplayEntry[]): void {
    this.entries = entries.slice(0, this.capacity).map((item) => ({
      features: Float32Array.from(item.features),
      target: item.target,
      priority: item.priority,
    }));
  }
}
