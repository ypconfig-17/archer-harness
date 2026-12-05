import type { ModelSpec, SerializedModelWeights, TrainBatch } from '../types.js';

/** 统一模型后端抽象：便于当前使用 tfjs-core，未来无缝切换到 GRU 或纯 TS Float32Array */
export interface ModelBackend {
  readonly name: string;
  readonly spec: ModelSpec;
  readonly parameterCount: number;
  readonly weightBytes: number;

  forward(
    input: Float32Array,
    hiddenState?: Float32Array,
  ): {
    scores: Float32Array;
    nextState?: Float32Array;
  };

  trainBatch(batch: TrainBatch): number;
  exportWeights(): SerializedModelWeights;
  importWeights(weights: SerializedModelWeights): void;
  dispose(): void;
}
